/**
 * Skill: a client's programmes and PO balance ("What programmes does Demo Pharma have?",
 * "PO balance for Demo Pharma").
 * Privacy: server_only. Answered by the server as a card; nothing is sent to the AI.
 * Access: the same rule and client scoping as Master One's client masters (see clientContacts.js).
 */
import { escapeRegex } from '../../../utils/escapeRegex.js';
import { zenAccess, zenData, zenLoaders } from './readOnlyData.js';
import { canReadClientMasters } from './clientContacts.js';
import { inr } from './financeShared.js';

const PROGRAM_WORDS_RE =
  /\b(programs?|programmes?|campaigns?|po balance|po value|purchase orders?|pos|po|camp types?|client masters?)\b/i;
const LEADING_FILLER_RE = /^(?:the|our|a|an|client|company|brand|customer)\s+/i;
const TRAILING_FILLER_RE = /\s+(?:client|company|brand|please|pls|plz|have|has|run|running)$/i;
const COMPANY_SUFFIX_RE = /\s+(?:pvt\.?|private|ltd\.?|limited|llp|inc\.?|corp\.?|co\.?)(?=\s|$)/gi;
const MAX_ITEMS = 8;

function cleanName(raw) {
  let name = String(raw || '').replace(/[“”"`]/g, '').replace(/[?.!,;:]+$/g, '').trim();
  for (let i = 0; i < 3; i += 1) name = name.replace(LEADING_FILLER_RE, '').replace(TRAILING_FILLER_RE, '').trim();
  return name.slice(0, 80);
}

export function extractProgramClientName(text) {
  const t = String(text || '').trim();
  const forMatch = t.match(/\b(?:for|of|under|from)\s+(.+?)\s*[?.!]*$/i);
  if (forMatch) {
    const name = cleanName(forMatch[1]);
    if (name && !PROGRAM_WORDS_RE.test(name)) return name;
  }
  // "What programmes does Demo Pharma have?" / "Demo Pharma's programmes"
  const does = t.match(/\b(?:does|do|has|have)\s+(.+?)\s+(?:have|has|run|got)\b/i);
  if (does) {
    const name = cleanName(does[1]);
    if (name && !PROGRAM_WORDS_RE.test(name)) return name;
  }
  const possessive = t.match(/^(?:what are\s+|show me\s+|list\s+)?(.+?)['’]s\s+/i);
  if (possessive) {
    const name = cleanName(possessive[1]);
    if (name && !PROGRAM_WORDS_RE.test(name)) return name;
  }
  return '';
}

export async function searchPrograms(name, user) {
  const regex = new RegExp(escapeRegex(name), 'i');
  const scoped = await zenAccess.resolveCampClientScope(user);
  let clientFilter = { isDeleted: false, name: regex };
  if (scoped) clientFilter = zenAccess.applyClientScopeToIdField(clientFilter, scoped, '_id');
  const clients = await zenData.clients.find(clientFilter).limit(20);
  const clientsById = new Map(clients.map((c) => [String(c._id), c]));
  let filter = { isDeleted: false, $or: [{ clientName: regex }, { clientId: { $in: [...clientsById.keys()] } }] };
  if (scoped) filter = zenAccess.applyClientScopeToIdField(filter, scoped, 'clientId');
  let rows = await zenData.clientMasters.find(filter).sort('-updatedAt').limit(50);
  if (Array.isArray(scoped)) rows = zenAccess.filterRowsByCampClientScope(rows, scoped, { master: true });
  return { rows, clientsById };
}

export default {
  id: 'client_programs',
  title: 'A client’s programmes and PO balance',
  privacy: 'server_only',

  match(text) {
    if (!PROGRAM_WORDS_RE.test(String(text || ''))) return null;
    const name = extractProgramClientName(text);
    return name.length >= 2 ? { name } : null;
  },

  canUse: canReadClientMasters,

  async run({ params, user }) {
    let { rows, clientsById } = await searchPrograms(params.name, user);
    if (!rows.length) {
      const core = params.name.replace(COMPANY_SUFFIX_RE, '').trim();
      if (core.length >= 2 && core !== params.name) ({ rows, clientsById } = await searchPrograms(core, user));
    }
    const balances = rows.length ? await zenLoaders.clientMasterPoBalances(rows) : new Map();
    const all = rows.map((row) => {
      const client = clientsById.get(String(row.clientId || ''));
      const po = balances.get(String(row._id || '')) || null;
      return {
        id: String(row._id || ''),
        clientName: String(client?.name || row.clientName || '').trim(),
        programName: String(row.programName || '').trim(),
        campName: String(row.campName || '').trim(),
        campType: String(row.campType || '').trim(),
        poTotal: po?.poTotalValue ? inr(po.poTotalValue) : '',
        poBilled: po?.poTotalValue ? inr(po.poBilledAmount) : '',
        poBalance: po?.poBalance != null && po?.poTotalValue ? inr(po.poBalance) : '',
      };
    });
    const items = all.slice(0, MAX_ITEMS);
    const clientNames = [...new Set(all.map((i) => i.clientName).filter(Boolean))];
    let text;
    if (!items.length) {
      text = `I couldn’t find a client matching “${params.name}” that you have access to. Check the spelling, or search in Master One.`;
    } else if (clientNames.length === 1) {
      text = `${clientNames[0]} has ${all.length} programme${all.length === 1 ? '' : 's'} in Master One.`;
    } else {
      text = `I found ${all.length} programmes across ${clientNames.length} matching clients.`;
    }
    return {
      text,
      card: items.length ? { kind: 'client_programs', query: params.name, items, more: Math.max(0, all.length - MAX_ITEMS) } : null,
      resultCount: all.length,
    };
  },

  forbiddenText: 'You don’t have access to client masters. Ask your admin if you need them.',
};
