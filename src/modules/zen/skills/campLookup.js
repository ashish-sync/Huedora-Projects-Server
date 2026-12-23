/**
 * Skill: one camp's status ("What's the status of camp 26-12-0012?", "Where is camp CAMP-104 at?").
 * Privacy: server_only. The card names the assigned HCW, so it goes straight to the user's browser
 * and is never sent to the AI. HCW phone numbers, selfies and GPS points are never included.
 * Access: Camp One read (camp system roles), limited to the programmes the user may see.
 */
import { formatDate } from '../../../utils/dateFormat.js';
import { toProperTitleCase } from '../../../utils/textFormat.js';
import { escapeRegex } from '../../../utils/escapeRegex.js';
import { campNote } from './campAnswers.js';
import { zenAccess, zenData, zenLoaders } from './readOnlyData.js';
import { PIPELINE_STATUS_LABELS, STAGE_LABELS } from './campPipeline.js';
import { PAYOUT_STATUS_LABELS } from './financeShared.js';

const CAMP_WORDS_RE = /\b(camps?|camp id)\b/i;
const COUNT_WORDS_RE = /\b(how many|count|number of|total|summary|summari[sz]e|breakdown|all)\b/i;
const IDENT_RE = /(?:^|[\s:#"“(])([A-Za-z0-9][A-Za-z0-9\-/_.]*\d[A-Za-z0-9\-/_.]*)(?=$|[\s?!,;)"”])/g;
const MAX_ITEMS = 5;

function isCalendarDate(id) {
  let m = id.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return Number(m[1]) >= 1900 && Number(m[2]) <= 12 && Number(m[3]) <= 31;
  m = id.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  return Boolean(m) && Number(m[3]) >= 1900 && Number(m[2]) <= 12 && Number(m[1]) <= 31;
}

export function extractCampIdentifier(text) {
  for (const m of String(text || '').matchAll(IDENT_RE)) {
    const id = m[1].replace(/[.\-/_]+$/, '');
    // Skip real dates like 2026-12-18 or 18/12/2026 (camp IDs such as 26-12-0012 are kept)
    if (isCalendarDate(id)) continue;
    if (id.length >= 3 && id.length <= 60) return id;
  }
  return '';
}

function timeRange(camp) {
  const start = String(camp.startTime || '').trim();
  const end = String(camp.endTime || '').trim();
  return start && end ? `${start} – ${end}` : start || end;
}

export function campItem(camp, now) {
  const { stage, status } = zenLoaders.campStageStatus(camp, now);
  const payout = camp.submittedToFinanceAt
    ? PAYOUT_STATUS_LABELS[String(camp.financePaymentStatus || 'not_paid')] || ''
    : '';
  return {
    id: String(camp._id || ''),
    campId: String(camp.campId || ''),
    client: String(camp.clientName || '').trim(),
    program: String(camp.programName || camp.campaignName || '').trim(),
    date: formatDate(camp.campDate) || String(camp.campDate || '').trim(),
    time: timeRange(camp),
    city: String(camp.city || '').trim(),
    stage: STAGE_LABELS[stage] || '',
    status: PIPELINE_STATUS_LABELS[status] || '',
    hcwName: toProperTitleCase(String(camp.hcwName || '').trim()),
    payout,
  };
}

export default {
  id: 'camp_lookup',
  title: 'Status of a specific camp',
  privacy: 'server_only',

  match(text) {
    const t = String(text || '');
    if (!CAMP_WORDS_RE.test(t) || COUNT_WORDS_RE.test(t)) return null;
    const identifier = extractCampIdentifier(t);
    return identifier ? { identifier } : null;
  },

  canUse: ({ user }) => zenAccess.canAccessCampModule(user),

  async run({ params, user, now = new Date() }) {
    const exact = new RegExp(`^${escapeRegex(params.identifier)}$`, 'i');
    const filter = await zenAccess.scopeCampFilter(user, { isDeleted: false, campId: exact });
    const rows = await zenData.camps.find(filter).limit(MAX_ITEMS + 1);
    const items = rows.slice(0, MAX_ITEMS).map((c) => campItem(c, now));
    let text;
    if (!items.length) {
      text = `I couldn’t find camp “${params.identifier}” among the camps you can see. Check the Camp ID, or search in Camp One.`;
    } else if (items.length === 1) {
      const c = items[0];
      const where = c.stage && c.status ? `${c.stage}: ${c.status}` : c.stage || 'not classified yet';
      text = `Camp ${c.campId}${c.client ? ` (${c.client})` : ''} is at ${where}${c.date ? `, camp date ${c.date}` : ''}.`;
      const camp = rows[0]?.toObject ? rows[0].toObject() : rows[0];
      const note = campNote(camp, { now, weatherFor: await zenLoaders.savedCampWeather([camp], now) });
      if (note) text += `\n${note}`;
    } else {
      text = `I found ${items.length}${rows.length > MAX_ITEMS ? '+' : ''} camps with ID “${params.identifier}”.`;
    }
    return {
      text,
      card: items.length ? { kind: 'camps', query: params.identifier, items, more: Math.max(0, rows.length - MAX_ITEMS) } : null,
      resultCount: items.length,
    };
  },

  forbiddenText: 'You don’t have access to Camp One, so I can’t look up camps for you. Ask your admin if you need it.',
};
