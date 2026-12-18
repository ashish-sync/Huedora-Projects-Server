/**
 * Skill: one asset's status ("What's the status of asset TY-BMD-0012?", "Who has serial SN12345?").
 * Privacy: server_only. The card includes the custodian's name, so it goes straight to the user's
 * browser and is never sent to the AI. Asset value and custodian phone numbers are never included.
 * Access: assets:read, the same permission as Asset One's asset detail screens.
 */
import { escapeRegex } from '../../../utils/escapeRegex.js';
import { zenAccess, zenData } from './readOnlyData.js';

export const ASSET_WORDS_RE = /\b(assets?|devices?|machines?|equipment|serial(?: (?:no|number))?|tag|inventory|units?)\b/i;
/** Count / summary questions belong to asset_counts, not a single-asset lookup. */
const COUNT_WORDS_RE = /\b(how many|count|number of|total|summary|summari[sz]e|breakdown|all)\b/i;
/** An identifier: has a digit, 3+ characters, letters/digits with - / _ . allowed inside. */
const IDENT_RE = /(?:^|[\s:#"“(])([A-Za-z0-9][A-Za-z0-9\-/_.]*\d[A-Za-z0-9\-/_.]*)(?=$|[\s?!,;)"”])/g;
const MAX_ITEMS = 5;

export function extractAssetIdentifier(text) {
  const t = String(text || '');
  for (const m of t.matchAll(IDENT_RE)) {
    const id = m[1].replace(/[.\-/_]+$/, '');
    if (id.length >= 3 && id.length <= 60) return id;
  }
  return '';
}

function toItem(a) {
  return {
    id: String(a._id || ''),
    name: String(a.deviceNameSnapshot || '').trim(),
    serialNumber: String(a.serialNumber || '').trim(),
    assetTag: String(a.assetTag || '').trim(),
    status: String(a.status || '').trim(),
    assetStatus: String(a.agreementStatus || '').trim(),
    custody: String(a.custody || '').trim(),
    custodianName: String(a.custodianName || '').trim(),
    city: String(a.location?.city || a.custodianCity || '').trim(),
  };
}

export default {
  id: 'asset_lookup',
  title: 'Status of a specific asset',
  privacy: 'server_only',

  match(text) {
    const t = String(text || '');
    if (!ASSET_WORDS_RE.test(t) || COUNT_WORDS_RE.test(t)) return null;
    const identifier = extractAssetIdentifier(t);
    return identifier ? { identifier } : null;
  },

  canUse: ({ permissions }) => zenAccess.hasPermission(permissions, zenAccess.PERMISSIONS.ASSETS_READ),

  async run({ params }) {
    const exact = new RegExp(`^${escapeRegex(params.identifier)}$`, 'i');
    let rows = await zenData.assets
      .find({ isDeleted: false, $or: [{ serialNumber: exact }, { assetTag: exact }, { qrCode: exact }] })
      .limit(MAX_ITEMS + 1);
    if (!rows.length) {
      const partial = new RegExp(escapeRegex(params.identifier), 'i');
      rows = await zenData.assets
        .find({ isDeleted: false, $or: [{ serialNumber: partial }, { assetTag: partial }] })
        .limit(MAX_ITEMS + 1);
    }
    const items = rows.slice(0, MAX_ITEMS).map(toItem);
    const more = Math.max(0, rows.length - MAX_ITEMS);
    let text;
    if (!items.length) {
      text = `I couldn’t find an asset with serial number or tag “${params.identifier}”. Check it, or search in Asset One.`;
    } else if (items.length === 1) {
      const a = items[0];
      const label = a.name ? `${a.name} (${a.serialNumber || a.assetTag})` : a.serialNumber || a.assetTag;
      text = `${label} is ${a.status || 'not set'}${a.assetStatus ? `, asset status ${a.assetStatus}` : ''}.`;
    } else {
      text = `I found ${items.length}${more ? '+' : ''} assets matching “${params.identifier}”.`;
    }
    return {
      text,
      card: items.length ? { kind: 'assets', query: params.identifier, items, more } : null,
      resultCount: items.length,
    };
  },

  forbiddenText: 'You don’t have access to Asset One, so I can’t look up assets for you. Ask your admin if you need it.',
};
