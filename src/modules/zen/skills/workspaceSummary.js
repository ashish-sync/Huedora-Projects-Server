/**
 * Skill: the whole picture ("Give me today's operations summary", "How are we doing this month?").
 * Privacy: ai_context. It only combines the other skills' count summaries, so nothing new is shared.
 * Access: each part is included only if the user may use that skill; nothing else is mentioned.
 */
import { isHowTo, stripDatePhrases } from './askShared.js';

const OVERALL_RE =
  /\b(?:operations?|ops|business|company|overall|workspace|tylo one|tracking dashboard|everything|daily|weekly|monthly|executive)\b.*\b(?:summary|overview|status|update|progress|snapshot|report|picture)\b|\b(?:summary|overview|status|update|progress|snapshot|report|picture)\b.*\b(?:operations?|ops|business|company|workspace|tylo one|tracking dashboard|everything|all modules)\b|\bhow (?:are we|is (?:the )?(?:business|company|everything)|are things) (?:doing|going|looking)\b/i;
/** A bare "summary", "today's summary" or "give me an update" also means everything. */
const BARE_RE = /^(?:(?:please\s+)?(?:give|show|get)\s+(?:me\s+)?)?(?:an?\s+|the\s+)?(?:quick\s+|full\s+|short\s+)?(?:summary|overview|update|snapshot)(?:\s+(?:please|for|of|on))?$/i;

/** @param parts the ai_context skills to combine, in order */
export function createWorkspaceSummary(parts) {
  return {
    id: 'workspace_summary',
    title: 'Summary across all modules',
    privacy: 'ai_context',
    /** Already covers every summary, so no other is added beside it. */
    exclusive: true,

    match(text) {
      const t = String(text || '');
      if (isHowTo(t)) return null;
      const bare = stripDatePhrases(t).replace(/[?.!]+$/, '').trim();
      return OVERALL_RE.test(t) || BARE_RE.test(bare) ? { question: t } : null;
    },

    canUse: (who) => parts.some((s) => s.canUse(who)),

    async run({ params, user, permissions, now }) {
      const allowed = parts.filter((s) => s.canUse({ user, permissions }));
      const results = await Promise.allSettled(
        allowed.map((s) =>
          s.run({ params: { question: params.question, sections: ['payouts', 'client', 'vendor'] }, user, permissions, now }),
        ),
      );
      const ok = results.filter((r) => r.status === 'fulfilled').map((r) => r.value);
      if (!ok.length) throw new Error('no module summary could be loaded');
      return {
        context: [
          'The user wants an overall summary. Cover the modules below in up to 8 short bullets, most important first (pending, overdue, on hold, danger), and mention only these modules.',
          ...ok.map((r) => r.context),
        ].join('\n\n'),
        resultCount: ok.reduce((n, r) => n + (r.resultCount || 0), 0),
      };
    },

    forbiddenContext: 'This user does not have access to any module figures. Say so politely and do not guess any numbers.',
  };
}
