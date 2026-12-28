/**
 * Skill: client SPOC / contact details ("What's the SPOC number for Demo Pharma Ltd?").
 * Privacy: server_only. Phone numbers and emails go straight to the user's browser as a card;
 * they are never sent to the AI and never written to the activity log.
 * Access: the same rule as GET /camp-ops/client-masters (canReadClientMaster) plus client scoping.
 */
import { escapeRegex } from '../../../utils/escapeRegex.js';
import { zenAccess, zenData } from './readOnlyData.js';

/** Words that clearly ask for contact details. "number" alone is not enough ("number of camps"). */
const CONTACT_WORDS_RE = /\b(spoc|contact(?: person| details)?|phone|mobile|e-?mail|cell)\b/i;
const LEADING_FILLER_RE = /^(?:the|our|a|an|client|company|brand|customer)\s+/i;
const TRAILING_FILLER_RE = /\s+(?:client|company|brand|please|pls|plz)$/i;
const COMPANY_SUFFIX_RE = /\s+(?:pvt\.?|private|ltd\.?|limited|llp|inc\.?|corp\.?|co\.?)(?=\s|$)/gi;
const MAX_ITEMS = 5;

function cleanName(raw) {
  let name = String(raw || '')
    .replace(/[“”"`]/g, '')
    .replace(/[?.!,;:]+$/g, '')
    .trim();
  for (let i = 0; i < 3; i += 1) {
    name = name.replace(LEADING_FILLER_RE, '').replace(TRAILING_FILLER_RE, '').trim();
  }
  return name.slice(0, 80);
}

/** Pull the client name out of a contact question, or '' if there isn't one. */
export function extractContactName(text) {
  const t = String(text || '').trim();
  const forMatch = t.match(/\b(?:for|of|at|from)\s+(.+?)\s*[?.!]*$/i);
  if (forMatch) {
    const name = cleanName(forMatch[1]);
    if (name && !CONTACT_WORDS_RE.test(name)) return name;
  }
  const possessive = t.match(
    /^(?:what(?:'s| is)\s+|who(?:'s| is)\s+|give me\s+|show me\s+|share\s+)?(.+?)(?:['’]s)?\s+(?:spoc|contact|phone|mobile|e-?mail)\b/i,
  );
  if (possessive) {
    const name = cleanName(possessive[1]);
    if (name && !/^(the|my|our|their|his|her|its)$/i.test(name)) return name;
  }
  return '';
}

/** Mirrors canReadClientMaster in campOps.routes.js; keep the two in step. */
export function canReadClientMasters({ user, permissions }) {
  if (zenAccess.canAccessCampModule(user)) return true;
  const { PERMISSIONS, RAISE_REQUEST_PERMISSIONS, hasPermission } = zenAccess;
  return [
    PERMISSIONS.ASSET_REQUESTS_READ,
    ...RAISE_REQUEST_PERMISSIONS,
    PERMISSIONS.ASSET_REQUESTS_APPROVE,
    PERMISSIONS.FINANCE_READ,
    PERMISSIONS.FINANCE_WRITE,
  ].some((p) => hasPermission(permissions, p));
}

async function searchClientMasters(name, user) {
  const regex = new RegExp(escapeRegex(name), 'i');
  const scoped = await zenAccess.resolveCampClientScope(user);

  let clientFilter = { isDeleted: false, name: regex };
  if (scoped) clientFilter = zenAccess.applyClientScopeToIdField(clientFilter, scoped, '_id');
  const clients = await zenData.clients.find(clientFilter).limit(20);
  const clientsById = new Map(clients.map((c) => [String(c._id), c]));

  let masterFilter = {
    isDeleted: false,
    $or: [{ clientName: regex }, { clientId: { $in: [...clientsById.keys()] } }],
  };
  if (scoped) masterFilter = zenAccess.applyClientScopeToIdField(masterFilter, scoped, 'clientId');
  let rows = await zenData.clientMasters.find(masterFilter).sort('-updatedAt').limit(50);
  if (Array.isArray(scoped)) rows = zenAccess.filterRowsByCampClientScope(rows, scoped, { master: true });

  const seen = new Set();
  const items = [];
  for (const row of rows) {
    const client = clientsById.get(String(row.clientId || ''));
    const item = {
      clientName: String(client?.name || row.clientName || '').trim(),
      programName: String(row.programName || '').trim(),
      spocName: String(row.spocName || '').trim(),
      spocNumber: String(row.spocNumber || '').trim(),
      spocEmail: String(row.spocEmail || '').trim(),
    };
    if (!item.spocName && !item.spocNumber && !item.spocEmail) continue;
    const key = [item.clientName, item.spocName, item.spocNumber, item.spocEmail].join('|').toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    items.push(item);
  }
  return items;
}

export default {
  id: 'client_contacts',
  title: 'Client SPOC and contact details',
  privacy: 'server_only',

  match(text) {
    if (!CONTACT_WORDS_RE.test(String(text || ''))) return null;
    const name = extractContactName(text);
    return name.length >= 2 ? { name } : null;
  },

  canUse: canReadClientMasters,

  async run({ params, user }) {
    let items = await searchClientMasters(params.name, user);
    // "Demo Pharma Ltd" vs stored "Demo Pharma Limited": retry on the core name
    if (!items.length) {
      const core = params.name.replace(COMPANY_SUFFIX_RE, '').trim();
      if (core.length >= 2 && core !== params.name) items = await searchClientMasters(core, user);
    }
    const total = items.length;
    const shown = items.slice(0, MAX_ITEMS);
    let text;
    if (!total) {
      text = `I couldn’t find a client matching “${params.name}” that you have access to. Check the spelling, or search for it in Master One.`;
    } else if (total === 1) {
      text = `Here’s the SPOC for ${shown[0].clientName || params.name}.`;
    } else {
      text = `I found ${total} matching client programs${total > MAX_ITEMS ? `; here are the first ${MAX_ITEMS}` : ''}.`;
    }
    return {
      text,
      card: shown.length
        ? { kind: 'client_contacts', query: params.name, items: shown, more: Math.max(0, total - MAX_ITEMS) }
        : null,
      resultCount: total,
    };
  },

  forbiddenText: 'You don’t have access to client contact details. Ask your admin if you need them.',
};
