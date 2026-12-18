/**
 * Skill: asset counts by status ("How many devices are under repair?", "Asset summary").
 * Privacy: ai_context. Only counts by lifecycle status, Asset Status and custody are given to the AI.
 * Access: assets:read, the same permission as Asset One.
 */
import { zenAccess, zenData } from './readOnlyData.js';
import { ASSET_WORDS_RE } from './assetLookup.js';

const COUNT_WORDS_RE =
  /\b(how many|count|number of|total|summary|summari[sz]e|breakdown|status|available|assigned|repairs?|maintenance|retired|disposed|lost|stolen|untraceable|end of life|custody|warehouse)\b/i;

function tally(rows, pick) {
  const counts = new Map();
  for (const row of rows) {
    const key = String(pick(row) || '').trim() || 'Not set';
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([k, n]) => `${k} ${n}`)
    .join(', ');
}

export function summarizeAssets(rows) {
  if (!rows.length) return 'Asset One inventory: no active assets.';
  return [
    `Asset One inventory (all active assets, as of now): ${rows.length} total.`,
    `- Lifecycle status: ${tally(rows, (r) => r.status)}`,
    `- Asset Status: ${tally(rows, (r) => r.agreementStatus)}`,
    `- Custody: ${tally(rows, (r) => r.custody)}`,
    `- Product type: ${tally(rows, (r) => r.productType || 'Medical Device')}`,
  ].join('\n');
}

export default {
  id: 'asset_counts',
  title: 'Asset counts by status',
  privacy: 'ai_context',

  match(text) {
    const t = String(text || '');
    return ASSET_WORDS_RE.test(t) && COUNT_WORDS_RE.test(t) ? {} : null;
  },

  canUse: ({ permissions }) => zenAccess.hasPermission(permissions, zenAccess.PERMISSIONS.ASSETS_READ),

  async run() {
    // Projection keeps this to the four fields counted: no names, values or contacts are read
    const rows = await zenData.assets.find(
      { isDeleted: false },
      { status: 1, agreementStatus: 1, custody: 1, productType: 1 },
    );
    return {
      context: `${summarizeAssets(rows)}\nWhere to see it: Asset One (filter the list by status, Asset Status or custody).`,
      resultCount: rows.length,
    };
  },

  forbiddenContext:
    'This user does not have access to Asset One. Say so politely and do not guess any asset numbers.',
};
