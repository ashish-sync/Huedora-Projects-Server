/**
 * Works out how to answer one question, before any answer text is written:
 *   1. a clear, simple lookup → answered from TYLO ONE data alone (no AI)
 *   2. a harder question → the AI plans the lookups (zen.planner.js), then writes the answer
 *   3. anything else → the AI answers from guidance, plus any matching totals
 * Everything the AI is given has names replaced by stand-ins (zen.mask.js).
 */
import { env } from '../../config/env.js';
import { AppError } from '../../utils/helpers.js';
import { createMasker, loadNameIndex } from './zen.mask.js';
import { isComparison, needsPlanning, planAndRun } from './zen.planner.js';
import { isZenAiEnabled } from './zen.service.js';
import { planZenSkills, resolveQuestion, runZenSkill } from './skills/index.js';

const MAX_CARDS = 3;

async function runByKeywords(question, runAs) {
  let plan = planZenSkills(question);
  const skipped = [];
  for (;;) {
    const planned = plan.serverOnly ? [plan.serverOnly] : plan.aiContext;
    const runs = await Promise.all(planned.map((m) => runZenSkill(m, runAs)));
    if (!plan.serverOnly || !runs[0].noMatch) return { plan, planned, runs };
    // The lookup turned out not to fit (e.g. no such client): plan again without it
    skipped.push(plan.serverOnly.skill.id);
    plan = planZenSkills(question, undefined, skipped);
  }
}

const metaOf = (ids, runs) =>
  ids.length
    ? {
        skill: ids.join('+'),
        skillStatus: runs.map((r) => r?.status || 'invalid').join('+'),
        results: runs.reduce((n, r) => n + (r?.resultCount ?? 0), 0),
      }
    : {};

function plannedLiveData({ results, cannotAnswer }) {
  return [
    results.length
      ? 'These lookups were run for the last question. Answer every part of it from them, starting with the direct answer. When comparing, give each figure with its dates and the difference. State the filters used (client, place, status, dates). If a lookup found nothing, say so. Matching records are shown to the user below your answer, so do not list them.'
      : '',
    ...results.map((r, i) => `${i + 1}. ${r.label}:\n${r.text}`),
    cannotAnswer
      ? `Part that TYLO ONE lookups could not answer: ${cannotAnswer} Say this plainly and briefly, and name the screen where the user can check it.`
      : '',
  ]
    .filter(Boolean)
    .join('\n\n');
}

/**
 * @returns {Promise<
 *   | { kind: 'data', text: string, card: object|null, ok: boolean, meta: object }
 *   | { kind: 'ai', messages, liveData: string, masker, cards: object[], meta: object }
 *   | { kind: 'off' }>}
 */
export async function prepareZenAnswer({ messages, user, permissions, now = new Date(), signal, fetchImpl }) {
  const runAs = { user, permissions, now };
  const asked = messages[messages.length - 1].content;
  const question = resolveQuestion(messages);
  const firstPlan = planZenSkills(question);
  const aiOn = isZenAiEnabled();
  // If the name list can't be read, nothing is sent to the AI at all
  let masker = null;
  const loadMasker = async () => {
    if (masker) return masker;
    try {
      masker = createMasker(await loadNameIndex());
    } catch (err) {
      console.warn(`[zen] name list unavailable: ${err?.message || err}`);
      throw new AppError('Zen could not get an answer right now. Please try again.', 503, 'ZEN_UNAVAILABLE');
    }
    return masker;
  };

  const planOn = aiOn && env.zenPlannerEnabled !== false;
  const gate = { question, rewritten: question !== asked, hasHistory: messages.length > 1, plan: firstPlan };
  const usePlan = planOn && (needsPlanning(gate) || needsPlanning({ ...gate, namesSomeone: /\[(?:Client|Person) \d+\]/.test((await loadMasker()).mask(question)) }));

  /** The AI's plan, run; null when planning failed or had nothing to look up. */
  async function answerByPlan() {
    await loadMasker();
    let outcome = null;
    try {
      const forPlan = [...messages.slice(0, -1), { role: 'user', content: question }];
      outcome = await planAndRun({ messages: forPlan, masker, user, permissions, now, signal, fetchImpl });
    } catch (err) {
      if (signal?.aborted) throw err;
      console.warn(`[zen] planning skipped: ${err?.code || err?.name || 'error'}`);
    }
    if (outcome && (outcome.results.length || outcome.cannotAnswer)) {
      const runs = outcome.results.map((r) => r.run);
      const meta = {
        ...metaOf(outcome.results.map((r) => r.tool), runs),
        planned: outcome.rounds,
        planTokens: outcome.tokens,
      };
      const only = outcome.results.length === 1 && !outcome.cannotAnswer ? runs[0] : null;
      // One exact lookup says it all: show it directly, no second AI request
      if (only?.status === 'ok' && only.text && !only.noMatch && !isComparison(question)) {
        return { kind: 'data', text: only.text, card: only.card || null, ok: true, meta };
      }
      return {
        kind: 'ai',
        messages: messages.map((m) => ({ ...m, content: masker.mask(m.content) })),
        liveData: plannedLiveData(outcome),
        masker,
        cards: runs.map((r) => r?.card).filter(Boolean).slice(0, MAX_CARDS),
        meta,
      };
    }
    return null;
  }

  if (usePlan) {
    const planned = await answerByPlan();
    if (planned) return planned;
  }

  const { plan, planned, runs } = await runByKeywords(question, runAs);
  // Nothing found by keywords: the wording may have been misread, so let the AI try once
  if (planOn && !usePlan && plan.serverOnly && runs[0].status === 'ok' && runs[0].resultCount === 0) {
    const second = await answerByPlan();
    if (second) return second;
  }
  const meta = metaOf(planned.map((m) => m.skill.id), runs);
  if (plan.serverOnly) {
    return { kind: 'data', text: runs[0].text, card: runs[0].card || null, ok: runs[0].status === 'ok', meta };
  }
  if (!aiOn) return { kind: 'off' };
  await loadMasker();
  return {
    kind: 'ai',
    messages: messages.map((m) => ({ ...m, content: masker.mask(m.content) })),
    liveData: [
      ...runs.map((r) => r.context).filter(Boolean),
      // Planning was wanted but did not work: totals for everyone must not pass as the answer
      usePlan && runs.length ? 'These are general totals for everyone. If the question asks about one client, person or place, or compares, say which part you could not look up and suggest asking again in a moment.' : '',
    ]
      .filter(Boolean)
      .join('\n\n'),
    masker,
    cards: [],
    meta,
  };
}
