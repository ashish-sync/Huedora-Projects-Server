/**
 * Zen skills: small, read-only capabilities that let Zen answer questions with live TYLO ONE data.
 *
 * Each skill (one file in this folder) declares:
 *   id, title
 *   privacy      'server_only' — results contain personal or sensitive data; the server answers
 *                  directly (text + card) and the AI never sees them (e.g. phone numbers)
 *                'ai_context'  — results are safe summaries (counts, totals); they're added to the
 *                  single AI request so Zen can answer in natural language
 *   match(text)  returns params when the question is for this skill, otherwise null (no AI used)
 *   canUse({ user, permissions })  the same permission rule as the app's own screen
 *   run({ params, user, permissions, now })
 *                server_only -> { text, card, resultCount }; ai_context -> { context, resultCount }
 *   forbiddenText (server_only) / forbiddenContext (ai_context)  used when canUse is false
 *
 * Skills read data ONLY through ./readOnlyData.js (read methods only). Zen never edits anything.
 * To add one: write a file like campPipeline.js and add it to ZEN_SKILLS below.
 * A question is answered by the first matching server_only skill; otherwise up to
 * ZEN_MAX_CONTEXT_SKILLS matching ai_context skills are combined into the one AI request.
 */
import clientContacts from './clientContacts.js';
import campPipeline from './campPipeline.js';
import assetLookup from './assetLookup.js';
import assetCounts from './assetCounts.js';
import financeLookup from './financeLookup.js';
import financeSummary from './financeSummary.js';
import campLookup from './campLookup.js';
import campSchedule from './campSchedule.js';
import sabTheek from './sabTheek.js';
import clientPrograms from './clientPrograms.js';

// Order matters: specific lookups first, then topic counts (assets before the broader camp words)
export const ZEN_SKILLS = Object.freeze([
  // server_only lookups (first match answers)
  clientContacts,
  clientPrograms,
  assetLookup,
  financeLookup,
  campLookup,
  // ai_context summaries (up to two are combined)
  sabTheek,
  assetCounts,
  financeSummary,
  campPipeline,
  campSchedule,
]);

export const ZEN_MAX_CONTEXT_SKILLS = 2;

/**
 * Everything a question needs: a server-only lookup, or the ai_context summaries to add.
 * @returns {{ serverOnly: {skill, params} | null, aiContext: {skill, params}[] }}
 */
export function planZenSkills(text, skills = ZEN_SKILLS) {
  for (const skill of skills) {
    if (skill.privacy !== 'server_only') continue;
    const params = skill.match(text);
    if (params) return { serverOnly: { skill, params }, aiContext: [] };
  }
  const aiContext = [];
  for (const skill of skills) {
    if (skill.privacy !== 'ai_context' || aiContext.length >= ZEN_MAX_CONTEXT_SKILLS) continue;
    const params = skill.match(text);
    if (params) aiContext.push({ skill, params });
  }
  return { serverOnly: null, aiContext };
}

/** The skill that leads the answer (the lookup, or the first summary), or null for how-to questions. */
export function matchZenSkill(text, skills = ZEN_SKILLS) {
  const plan = planZenSkills(text, skills);
  return plan.serverOnly || plan.aiContext[0] || null;
}

/**
 * Run a matched skill under the user's own permissions.
 * @returns {Promise<{ status: 'ok' | 'forbidden' | 'failed', text?, card?, context?, resultCount? }>}
 */
export async function runZenSkill({ skill, params }, { user, permissions, now }) {
  if (!skill.canUse({ user, permissions })) {
    return skill.privacy === 'server_only'
      ? { status: 'forbidden', text: skill.forbiddenText, card: null, resultCount: 0 }
      : { status: 'forbidden', context: skill.forbiddenContext, resultCount: 0 };
  }
  try {
    const out = await skill.run({ params, user, permissions, now });
    return { status: 'ok', ...out };
  } catch (err) {
    console.warn(`[zen] skill ${skill.id} failed: ${err?.message || err}`);
    return skill.privacy === 'server_only'
      ? {
          status: 'failed',
          text: 'I couldn’t look that up right now. Please try again in a moment.',
          card: null,
          resultCount: 0,
        }
      : {
          status: 'failed',
          context: 'Live data could not be loaded right now. Say so and point the user to the right screen; do not guess numbers.',
          resultCount: 0,
        };
  }
}
