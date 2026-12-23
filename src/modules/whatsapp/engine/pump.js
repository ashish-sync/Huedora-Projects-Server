/**
 * In-process pump (ADR-003): drains webhook events, dispatches due messages and sweeps
 * orphan statuses. Leases make it safe to run on several processes (web + worker).
 */
import { getWhatsAppConfig } from '../whatsapp.config.js';
import { PURPOSE } from '../whatsapp.constants.js';
import { recordOptOut } from '../contacts.service.js';
import { dispatchDue, setDispatcherHooks } from './dispatcher.js';
import { runUpkeep } from './upkeep.js';
import {
  drainWebhookEvents,
  reconcileOrphansForWamid,
  sweepOrphanStatuses,
} from '../webhook/webhook.service.js';

let timer = null;
let ticking = false;
let tickCount = 0;
let wired = false;

/** Connect dispatcher callbacks to the webhook/consent services (no import cycle). */
export function wireWhatsAppEngine() {
  if (wired) return;
  wired = true;
  setDispatcherHooks({
    onAccepted: (msg) => reconcileOrphansForWamid(msg.wamid),
    onMarketingOptOut: (msg) => (msg.waContactId
      ? recordOptOut({
        waContactId: msg.waContactId,
        source: 'meta_131050',
        reason: 'Meta reported the user stopped marketing messages',
        purposeOnly: PURPOSE.MARKETING,
      })
      : null),
  });
}

export async function runWhatsAppTick() {
  if (ticking) return { skipped: true };
  ticking = true;
  tickCount += 1;
  try {
    const webhooks = await drainWebhookEvents({ limit: 20 });
    const dispatch = await dispatchDue();
    // Orphan sweep is cheap but not urgent: every 15th tick (~30 s at default poll).
    const orphans = tickCount % 15 === 0 ? await sweepOrphanStatuses({ limit: 50 }) : null;
    if (tickCount % 15 === 0) await runUpkeep();
    return { webhooks, dispatch, orphans };
  } catch (err) {
    console.error('[whatsapp] pump tick failed:', err?.message || err);
    return { error: String(err?.message || err) };
  } finally {
    ticking = false;
  }
}

export function startWhatsAppPump() {
  wireWhatsAppEngine();
  const cfg = getWhatsAppConfig();
  if (!cfg.pumpEnabled || timer) return false;
  timer = setInterval(() => void runWhatsAppTick(), cfg.dispatchPollMs);
  if (typeof timer.unref === 'function') timer.unref();
  setTimeout(() => void runWhatsAppTick(), 3000).unref?.();
  return true;
}

export function stopWhatsAppPump() {
  if (timer) clearInterval(timer);
  timer = null;
}
