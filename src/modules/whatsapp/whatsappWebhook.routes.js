/**
 * Public Meta webhook (ADR-005). Mounted at /api/v1/whatsapp/webhook BEFORE the
 * authenticated WhatsApp router. Authenticity comes from the HMAC signature, not a session.
 *
 * Requires req.rawBody (captured by the global JSON parser in app.js for webhook paths).
 */
import { Router } from 'express';
import { asyncHandler } from '../../utils/helpers.js';
import { getWhatsAppConfig } from './whatsapp.config.js';
import { safeEqual, verifyMetaSignature } from './webhook/signature.js';
import { persistWebhookEvent, processWebhookEventById } from './webhook/webhook.service.js';

const router = Router();

router.get('/', (req, res) => {
  const cfg = getWhatsAppConfig();
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  if (mode === 'subscribe' && cfg.verifyToken && safeEqual(token, cfg.verifyToken) && challenge != null) {
    return res.status(200).type('text/plain').send(String(challenge));
  }
  return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Webhook verification failed' } });
});

router.post(
  '/',
  asyncHandler(async (req, res) => {
    const cfg = getWhatsAppConfig();
    const raw = req.rawBody;
    if (!Buffer.isBuffer(raw) || !raw.length) {
      return res.status(400).json({ error: { code: 'BAD_REQUEST', message: 'Expected a JSON body' } });
    }
    const signed = verifyMetaSignature(raw, req.get('X-Hub-Signature-256'), cfg.appSecret);
    const unsignedAllowed = !cfg.appSecret && cfg.allowUnsignedWebhooks;
    if (!signed && !unsignedAllowed) {
      console.warn(`[whatsapp] webhook rejected: bad or missing signature (request ${req.requestId})`);
      return res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Invalid webhook signature' } });
    }

    const payload = req.body;
    if (payload?.object !== 'whatsapp_business_account') return res.sendStatus(200);

    // Persist before acknowledging: if this throws, Meta gets a 5xx and retries.
    const { id, inserted } = await persistWebhookEvent(raw, payload);
    res.sendStatus(200);
    if (inserted) {
      setImmediate(() => {
        processWebhookEventById(id).catch((err) => {
          console.error('[whatsapp] webhook processing failed (will retry):', err?.message || err);
        });
      });
    }
    return undefined;
  }),
);

export default router;
