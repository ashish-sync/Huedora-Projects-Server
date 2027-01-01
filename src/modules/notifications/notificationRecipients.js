/**
 * Recipient expansion / scoping for Notification Center.
 * Keep inbox rows per-user; managers get their own copy when opted in.
 */

import {
  resolveManagerChainIds,
} from '../users/user.hierarchy.js';

function dedupeIds(ids = []) {
  const out = [];
  const seen = new Set();
  for (const id of ids) {
    const s = String(id || '').trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

/**
 * Append reporting managers for each primary recipient.
 * @param {'direct'|'chain'|true|false} mode
 */
export async function expandWithReportingManagers(recipientIds = [], mode = 'chain') {
  if (!mode) return dedupeIds(recipientIds);
  const depth = mode === 'direct' ? 1 : 16;
  const extras = [];
  for (const id of dedupeIds(recipientIds)) {
    const chain = await resolveManagerChainIds(id, { maxDepth: depth });
    if (mode === 'direct') {
      if (chain[0]) extras.push(chain[0]);
    } else {
      extras.push(...chain);
    }
  }
  return dedupeIds([...recipientIds, ...extras]);
}

