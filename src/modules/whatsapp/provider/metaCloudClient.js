/**
 * Meta WhatsApp Business Cloud API client (ADR-002). No SDK — fetch with timeouts.
 *
 * Provider interface (shared with mockProvider):
 *   sendMessage(payload) → { wamid, contactWaId, raw }
 *   listTemplates({ limit, after }) → { templates, nextCursor }
 *   markRead(wamid) → { ok }
 */
import { getWhatsAppConfig } from '../whatsapp.config.js';
import { ProviderError, classifyMetaError, classifyNetworkError } from './errors.js';

export function createMetaCloudClient(overrides = {}) {
  const cfg = { ...getWhatsAppConfig(), ...overrides };
  const fetchImpl = overrides.fetch || globalThis.fetch;

  function assertConfigured(needWaba = false) {
    if (!cfg.accessToken || !cfg.phoneNumberId) {
      throw new ProviderError('WhatsApp Cloud API credentials are not configured', {
        kind: 'auth',
        code: 'NOT_CONFIGURED',
      });
    }
    if (needWaba && !cfg.wabaId) {
      throw new ProviderError('WHATSAPP_WABA_ID is not configured', { kind: 'permanent', code: 'NOT_CONFIGURED' });
    }
  }

  async function call(method, path, body) {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, cfg.requestTimeoutMs);
    let res;
    try {
      res = await fetchImpl(`${cfg.graphBaseUrl}/${cfg.graphVersion}/${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${cfg.accessToken}`,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
    } catch (error) {
      throw classifyNetworkError(error, { timedOut });
    } finally {
      clearTimeout(timer);
    }
    let json = null;
    try {
      json = await res.json();
    } catch {
      json = null;
    }
    if (!res.ok || json?.error) throw classifyMetaError(res.status, json);
    return json;
  }

  return {
    name: 'meta',
    async sendMessage(payload) {
      assertConfigured();
      const raw = await call('POST', `${cfg.phoneNumberId}/messages`, {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        ...payload,
      });
      const wamid = raw?.messages?.[0]?.id;
      if (!wamid) {
        // 2xx without an id: Meta accepted the HTTP call but we cannot correlate it.
        throw new ProviderError('Meta response did not include a message id', { kind: 'ambiguous', code: 'NO_WAMID' });
      }
      return { wamid, contactWaId: raw?.contacts?.[0]?.wa_id || null, raw };
    },
    async listTemplates({ limit = 100, after = '' } = {}) {
      assertConfigured(true);
      const qs = new URLSearchParams({
        limit: String(limit),
        fields: 'name,language,status,category,components,id,quality_score,rejected_reason',
      });
      if (after) qs.set('after', after);
      const raw = await call('GET', `${cfg.wabaId}/message_templates?${qs}`);
      return { templates: raw?.data || [], nextCursor: raw?.paging?.next ? raw?.paging?.cursors?.after || '' : '' };
    },
    async markRead(wamid) {
      assertConfigured();
      await call('POST', `${cfg.phoneNumberId}/messages`, {
        messaging_product: 'whatsapp',
        status: 'read',
        message_id: wamid,
      });
      return { ok: true };
    },
  };
}
