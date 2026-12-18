/**
 * Skill: one client at a glance ("Summary for Demo Pharma", "How is Demo Pharma doing this month?").
 * Privacy: server_only. Answered as a card; nothing is sent to the AI.
 * Access: each part follows its own screen: camps (Camp One), programmes and PO (Master One),
 * invoices (Finance One). Parts the user may not see are left out.
 */
import { escapeRegex } from '../../../utils/escapeRegex.js';
import { coreCompanyName, extractNames, inRange, isHowTo, parseDateRange, stripDatePhrases, tally, thisMonth } from './askShared.js';
import { STAGE_LABELS } from './campPipeline.js';
import { canReadClientMasters } from './clientContacts.js';
import { searchPrograms } from './clientPrograms.js';
import { ISSUED_STATUSES, RECEIVABLE_TYPES, SETTLED_PAYMENT_STATUSES, canReadFinance, inr } from './financeShared.js';
import { zenAccess, zenData, zenLoaders } from './readOnlyData.js';
import { recordsCard } from './recordsCard.js';

const SUMMARY_RE = /\b(summary|summari[sz]e|overview|snapshot|update|picture|report)\b/i;

/** "How is Demo Pharma doing" → Demo Pharma; "Demo Pharma summary" → Demo Pharma */
export function extractSummaryClient(text) {
  const t = stripDatePhrases(text).replace(/[?.!]+$/, '').trim();
  const doing = t.match(/\bhow (?:is|are|has)\s+(.+?)\s+(?:doing|going|performing|been doing|looking)\b/i);
  const generic = (name) => extractNames(`for ${name}`).party;
  if (doing) return generic(doing[1]);
  if (!SUMMARY_RE.test(t)) return '';
  const named = extractNames(t).party;
  if (named) return named;
  const lead = t.match(/^(?:(?:give|show|get)\s+(?:me\s+)?)?(?:an?\s+|the\s+)?(?:client\s+)?(.+?)\s+(?:client\s+)?(?:summary|overview|snapshot)$/i);
  return lead ? generic(lead[1]) : '';
}

export default {
  id: 'client_summary',
  title: 'One client at a glance',
  privacy: 'server_only',

  match(text) {
    const t = String(text || '');
    if (isHowTo(t)) return null;
    const name = extractSummaryClient(t);
    return name ? { name, question: t } : null;
  },

  canUse: ({ user, permissions }) =>
    zenAccess.canAccessCampModule(user) || canReadClientMasters({ user, permissions }) || canReadFinance({ permissions }),

  async run({ params, user, permissions, now = new Date() }) {
    const asked = parseDateRange(params.question, now);
    const range = asked || thisMonth(now);
    const core = coreCompanyName(params.name);
    const nameRe = new RegExp(escapeRegex(core), 'i');
    const seeCamps = zenAccess.canAccessCampModule(user);
    const seeMasters = canReadClientMasters({ user, permissions });
    const seeFinance = canReadFinance({ permissions });
    const [camps, programs, invoices] = await Promise.all([
      seeCamps ? zenLoaders.campsInRange(user, range, [{ clientName: nameRe }]) : [],
      seeMasters ? searchPrograms(core, user).then((r) => r.rows) : [],
      seeFinance ? zenData.commercialDocs.find({ isDeleted: false, documentType: { $in: RECEIVABLE_TYPES }, recipientName: nameRe }) : [],
    ]);
    const names = new Map();
    for (const n of [...programs.map((p) => p.clientName), ...camps.map((c) => c.clientName), ...invoices.map((d) => d.recipientName)]) {
      const clean = String(n || '').trim();
      if (clean && nameRe.test(clean) && !names.has(clean.toLowerCase())) names.set(clean.toLowerCase(), clean);
    }
    // Not a client after all ("summary of the festival"): let Zen answer the question normally
    if (!names.size) return { noMatch: true };

    const fields = {};
    if (seeMasters) {
      fields.Programmes = programs.length;
      const balances = programs.length ? await zenLoaders.clientMasterPoBalances(programs) : new Map();
      const withPo = [...balances.values()].filter((b) => b?.poTotalValue);
      if (withPo.length) {
        fields['PO total'] = inr(withPo.reduce((n, b) => n + (Number(b.poTotalValue) || 0), 0));
        fields['PO balance'] = inr(withPo.reduce((n, b) => n + (Number(b.poBalance) || 0), 0));
      }
    }
    if (seeCamps) {
      fields[`Camps, ${range.label}`] = camps.length;
      if (camps.length) fields['By stage'] = tally(camps, (c) => STAGE_LABELS[zenLoaders.campStageStatus(c, now).stage] || 'Other');
    }
    if (seeFinance) {
      const issued = invoices.filter((d) => ISSUED_STATUSES.has(d.status));
      const billed = issued.filter((d) => inRange(d.documentDate, asked));
      fields[asked ? `Billed, ${asked.label}` : 'Billed so far'] = inr(billed.reduce((n, d) => n + (Number(d.grandTotal) || 0), 0));
      fields['Outstanding now'] = inr(
        issued
          .filter((d) => !SETTLED_PAYMENT_STATUSES.has(d.paymentStatus))
          .reduce((n, d) => n + Math.max(0, (Number(d.grandTotal) || 0) - (Number(d.paidAmount) || 0) - (Number(d.tdsAmount) || 0)), 0),
      );
    }
    const list = [...names.values()];
    return {
      text:
        list.length === 1
          ? `Here’s ${list[0]} at a glance.`
          : `${list.length} clients match “${params.name}”. Here they are together; use a fuller name for just one.`,
      card: recordsCard({
        label: 'Client summary',
        items: [{ title: list.slice(0, 3).join(', ') + (list.length > 3 ? ` and ${list.length - 3} more` : ''), fields }],
        ...(seeCamps ? { to: '/camp-one/manage', linkLabel: 'Open Camp One' } : {}),
      }),
      resultCount: list.length,
    };
  },

  forbiddenText: 'You don’t have access to client information. Ask your admin if you need it.',
};
