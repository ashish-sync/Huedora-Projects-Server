/**
 * Skills: Verification One (devices are verified twice a month).
 *  - verification_list (server_only): which devices are in Danger, Caution or still to verify.
 *    Cards name the custodian, so they never reach the AI; phone numbers and links are never included.
 *  - verification_counts (ai_context): counts only.
 * Access: verifications:read, the same as the Verification One board.
 */
import { formatDate } from '../../../utils/dateFormat.js';
import { isHowTo, istDay, parseDateRange, plural, wantsCount, wantsList } from './askShared.js';
import { zenAccess, zenLoaders } from './readOnlyData.js';
import { recordsCard } from './recordsCard.js';

const VERIFY_RE = /\b(verifications?|verification one|verified|unverified|to verify|in danger|in caution)\b/i;
/** Contact KYC, camp payments and certificates are checked in other modules. */
const OTHER_RE = /\b(kyc|contacts?|hcws?|payments?|certificates?|agreements?|camps?|bills?|invoices?|under verification)\b/i;
const LABEL = { SAFE: 'Safe', CAUTION: 'Caution', DANGER: 'Danger' };

const canUse = ({ permissions }) => zenAccess.hasPermission(permissions, zenAccess.PERMISSIONS.VERIFICATIONS_READ);
const isVerifyQuestion = (t) => VERIFY_RE.test(t) && !OTHER_RE.test(t) && !isHowTo(t);

/** Today, or the last day of a past period that was asked about (as the board does for a past "To" date). */
function boardDay(question, now) {
  const today = istDay(now);
  const range = parseDateRange(question, now);
  return range && range.to < today ? range.to : today;
}
const monthName = (day) => `${day.slice(5, 7)}-${day.slice(0, 4)}`;

function wantedCondition(q) {
  if (/\bdanger\b/i.test(q)) return 'DANGER';
  if (/\bcaution\b/i.test(q)) return 'CAUTION';
  return /\b(safe|fully verified)\b/i.test(q) ? 'SAFE' : '';
}

export const verificationList = {
  id: 'verification_list',
  title: 'Devices still to verify',
  privacy: 'server_only',

  match(text) {
    const t = String(text || '');
    return isVerifyQuestion(t) && wantsList(t) ? { question: t } : null;
  },

  canUse,

  async run({ params, now = new Date() }) {
    const day = boardDay(params.question, now);
    const want = wantedCondition(params.question);
    const rows = (await zenLoaders.verificationBoard(day))
      .filter(({ condition: c }) => (want ? c.condition === want : c.nextRound !== null))
      .sort((a, b) => a.condition.roundsDone - b.condition.roundsDone);
    const what = want ? `in ${LABEL[want]}` : 'still to be verified';
    return {
      text: `${plural(rows.length, 'device')} ${rows.length === 1 ? 'is' : 'are'} ${what} for ${monthName(day)}.`,
      card: recordsCard({
        label: 'Verification One devices',
        items: rows.map(({ asset, condition: c }) => ({
          id: asset._id,
          title: asset.deviceNameSnapshot || 'Device',
          sub: asset.serialNumber || asset.assetTag || '',
          fields: {
            Condition: LABEL[c.condition],
            Verified: `${c.roundsDone} of ${c.roundsRequired}`,
            'Last verified': c.lastVerifiedAt ? formatDate(c.lastVerifiedAt) : 'Never',
            Custodian: asset.custodianName,
          },
        })),
        to: '/verification-one',
        linkLabel: 'Open Verification One',
      }),
      resultCount: rows.length,
    };
  },

  forbiddenText: 'You don’t have access to Verification One. Ask your admin if you need it.',
};

export function summarizeVerification(rows, day) {
  const n = (fn) => rows.filter(({ condition }) => fn(condition)).length;
  const inState = (state) => n((c) => c.condition === state);
  return [
    `Verification One for ${monthName(day)} (each eligible device is verified twice a month): ${rows.length} devices.`,
    `- Condition: Safe ${inState('SAFE')}, Caution ${inState('CAUTION')}, Danger ${inState('DANGER')}`,
    `- Both verifications done: ${n((c) => c.roundsDone >= 2)}; second still due: ${n((c) => c.roundsDone === 1)}; none done yet: ${n((c) => c.roundsDone === 0)}`,
  ].join('\n');
}

export const verificationCounts = {
  id: 'verification_counts',
  title: 'Verification One counts',
  privacy: 'ai_context',

  match(text) {
    const t = String(text || '');
    if (!isVerifyQuestion(t)) return null;
    return wantsCount(t) ||
      /\b(pending|status|due|left|danger|caution|unverified|not verified|progress|overdue)\b/i.test(t)
      ? { question: t }
      : null;
  },

  canUse,

  async run({ params, now = new Date() }) {
    const day = boardDay(params.question, now);
    const rows = await zenLoaders.verificationBoard(day);
    return {
      context: `${summarizeVerification(rows, day)}\nWhere to see it: Verification One.`,
      resultCount: rows.length,
    };
  },

  forbiddenContext: 'This user does not have access to Verification One. Say so politely and do not guess any numbers.',
};
