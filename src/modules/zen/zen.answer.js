/**
 * Works out how to answer one question, before any answer text is written:
 *   1. a clear, simple lookup → answered from TYLO ONE data alone (no AI)
 *   2. a harder question → the AI plans the lookups (zen.planner.js), then writes the answer,
 *      or asks one short question back when it can't tell what is meant
 *      ("Is…?", "Any…?", "Why…?" and Hinglish get a worded answer too, from the same lookup)
 *   3. anything else → the AI answers from guidance, plus any matching totals
 * Everything the AI is given has names replaced by stand-ins (zen.mask.js).
 */
import { env } from '../../config/env.js';
import { AppError } from '../../utils/helpers.js';
import { createMasker, loadNameIndex } from './zen.mask.js';
import { isComparison, needsPlanning, planAndRun } from './zen.planner.js';
import { isZenAiEnabled } from './zen.service.js';
import { followsAFollowUp, planZenSkills, resolveQuestion, runZenSkill } from './skills/index.js';
import { isHinglish, wantsWords } from './skills/askShared.js';
import { ZEN_TOOLS, resultForAi } from './zen.tools.js';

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

/** One record's details, contacts and the inbox live on the card: the AI has no more to say about them. */
const SHOWN_DIRECTLY = new Set(['camp_record', 'finance_record', 'asset_record', 'client_contact', 'client_programmes', 'my_inbox']);
const TOOL_OF_SKILL = new Map(Object.entries(ZEN_TOOLS).map(([name, t]) => [t.skill.id, name]));

const YES_NO_RE = /^\s*(?:(?:so|and|but|ok(?:ay)?)[,\s]+)*(?:is|are|was|were|do|does|did|has|have|will|can|should|any|anything|anyone)\b/i;

function plannedLiveData({ question, results, cannotAnswer = '', meaning = '' }) {
  return [
    meaning ? `What the last question means, read with the earlier messages: ${meaning}` : '',
    results.length
      ? 'These lookups were run for the last question. Answer every part of it from them, starting with the direct answer. Only when the user compares, give each figure with its period and the difference. Work the client, place, status and period into the sentence naturally; never mention filters that were not used. Write dates as DD-MM-YYYY, or the month’s name for a whole month. If a lookup found nothing, say so. Matching records are shown to the user below your answer, so do not list them or say where to view them.'
      : '',
    results.length && !YES_NO_RE.test(question) && !isHinglish(question) ? 'This is not a yes/no question, so do not start with "Yes" or "No".' : '',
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
 *   | { kind: 'ai', messages, liveData: string, masker, cards: object[], meta: object, plain?: { text, card } }
 *   | { kind: 'off' }>}
 *   plain: the lookup's own wording, to show if the AI turns out to be busy
 */
export async function prepareZenAnswer({ messages, user, permissions, now = new Date(), signal, fetchImpl }) {
  const runAs = { user, permissions, now };
  const asked = messages[messages.length - 1].content;
  const planOn = isZenAiEnabled() && env.zenPlannerEnabled !== false;
  // Dates added to a follow-up of a follow-up need the whole conversation, which only the AI can read
  const deep = planOn && resolveQuestion(messages) !== asked && followsAFollowUp(messages);
  const question = deep ? asked : resolveQuestion(messages);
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

  const gate = { question, rewritten: question !== asked, hasHistory: messages.length > 1, plan: firstPlan };
  const usePlan = planOn && (deep || needsPlanning(gate) || needsPlanning({ ...gate, namesSomeone: /\[(?:Client|Person) \d+\]/.test((await loadMasker()).mask(question)) }));

  const maskedMessages = () => messages.map((m) => ({ ...m, content: masker.mask(m.content) }));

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
    if (outcome?.clarify && !outcome.cannotAnswer) {
      const text = masker.unmask(outcome.clarify);
      return { kind: 'data', text, card: null, ok: true, meta: { asksBack: true, planned: outcome.rounds, planTokens: outcome.tokens } };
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
      const exact = only?.status === 'ok' && only.text && !only.noMatch ? { text: only.text, card: only.card || null } : null;
      // Mid-conversation, a reply should sound like one
      const worded = isComparison(question) || ((messages.length > 1 || wantsWords(question)) && !SHOWN_DIRECTLY.has(outcome.results[0]?.tool));
      if (exact && !worded) return { kind: 'data', ...exact, ok: true, meta };
      return {
        kind: 'ai',
        messages: maskedMessages(),
        liveData: plannedLiveData({ ...outcome, question }),
        masker,
        cards: runs.map((r) => r?.card).filter(Boolean).slice(0, MAX_CARDS),
        meta,
        ...(exact ? { plain: exact } : {}),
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
    const [run] = runs;
    const tool = TOOL_OF_SKILL.get(plan.serverOnly.skill.id);
    if (planOn && run.status === 'ok' && tool && !SHOWN_DIRECTLY.has(tool) && !plan.serverOnly.params?.identifier && wantsWords(question)) {
      await loadMasker();
      return {
        kind: 'ai',
        messages: maskedMessages(),
        liveData: plannedLiveData({ question, results: [{ label: tool, text: resultForAi(tool, run, masker) }] }),
        masker,
        cards: run.card ? [run.card] : [],
        meta,
        plain: { text: run.text, card: run.card || null },
      };
    }
    return { kind: 'data', text: runs[0].text, card: runs[0].card || null, ok: runs[0].status === 'ok', meta };
  }
  if (!aiOn) return { kind: 'off' };
  await loadMasker();
  return {
    kind: 'ai',
    messages: maskedMessages(),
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
