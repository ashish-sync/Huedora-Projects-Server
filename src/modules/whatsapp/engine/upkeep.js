/**
 * Background upkeep run by the pump:
 *  - sorts conversations into HCW, client, internal and unknown,
 *  - keeps our copy of the templates in step with Meta (approvals, rejections, category changes), and
 *  - deletes message text once the retention period in Settings has passed.
 */
import { WA_COLLECTIONS } from '../whatsapp.constants.js';
import { getWhatsAppConfig } from '../whatsapp.config.js';
import { getSettings } from '../whatsapp.model.js';
import { updateWhere } from '../whatsapp.atomic.js';
import { syncTemplates } from '../templates.service.js';
import { sortConversations } from '../conversationGroups.js';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const SYNC_EVERY_MS = 6 * 60 * MINUTE;
const RETRY_MS = 10 * MINUTE;

let nextSyncAt = 0;
let nextCleanUpAt = 0;

/** Meta told us a template changed: read them all again at the next upkeep run. */
export function refreshTemplatesSoon() {
  nextSyncAt = 0;
}

/** Keeps who, when, status and cost; removes what was said. Returns how many messages were cleared. */
export async function deleteExpiredText(now = Date.now()) {
  const { retentionDays } = await getSettings();
  const before = new Date(now - retentionDays * DAY).toISOString();
  const cleared = { renderedBody: '', text: null, inbound: null, textDeletedAt: new Date(now).toISOString() };
  const due = { createdAt: { $lt: before }, textDeletedAt: { $exists: false } };
  const templates = await updateWhere(WA_COLLECTIONS.MESSAGES, { ...due, type: 'template' }, {
    set: { ...cleared, 'template.params': [], 'template.headerParams': [], 'template.linkButton': null }, unset: ['providerPayload'],
  });
  const others = await updateWhere(WA_COLLECTIONS.MESSAGES, due, { set: cleared, unset: ['providerPayload'] });
  await updateWhere(WA_COLLECTIONS.CONVERSATIONS, { lastMessageAt: { $lt: before }, lastMessagePreview: { $nin: ['', null] } }, { set: { lastMessagePreview: '' } });
  // Raw events hold the full number and text; the row itself stays so a repeat is still recognised.
  await updateWhere(WA_COLLECTIONS.WEBHOOK_EVENTS, {
    receivedAt: { $lt: before }, status: { $in: ['processed', 'dead', 'ignored'] }, payload: { $ne: null },
  }, { set: { payload: null } });
  return templates + others;
}

export async function runUpkeep(now = Date.now()) {
  await sortConversations(now).catch((err) => console.warn('[whatsapp] conversations not sorted (will retry):', err?.message || err));
  const cfg = getWhatsAppConfig();
  if (cfg.provider === 'meta' && cfg.accessToken && cfg.wabaId && now >= nextSyncAt) {
    nextSyncAt = now + RETRY_MS;
    try {
      await syncTemplates();
      // Unless Meta reported another change while we were reading.
      if (nextSyncAt) nextSyncAt = now + SYNC_EVERY_MS;
    } catch (err) {
      console.warn('[whatsapp] templates not refreshed (will retry):', err?.message || err);
    }
  }
  if (now >= nextCleanUpAt) {
    nextCleanUpAt = now + DAY;
    const n = await deleteExpiredText(now);
    if (n) console.log(`[whatsapp] deleted the text of ${n} message(s) past the retention period`);
  }
}
