/**
 * Meta WhatsApp Business Cloud API client (ADR-002). No SDK — fetch with timeouts.
 *
 * Provider interface (shared with mockProvider):
 *   sendMessage(payload) → { wamid, contactWaId, raw }
 *   listTemplates({ limit, after }) → { templates, nextCursor }
 *   markRead(wamid) → { ok }
 *   downloadMedia(mediaId) → { data, mimeType }
 *   uploadMedia({ data, mimeType, name }) → media id
 */
import { getWhatsAppConfig } from '../whatsapp.config.js';
import { LIMITS } from '../whatsapp.constants.js';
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
          ...(body && !(body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body instanceof FormData ? body : body && JSON.stringify(body),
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
    async downloadMedia(mediaId) {
      assertConfigured();
      const info = await call('GET', encodeURIComponent(mediaId));
      const url = new URL(String(info?.url || ''));
      // Our key goes with this request, so only ever to Meta's own file servers.
      if (url.protocol !== 'https:' || !/(^|\.)(fbsbx\.com|facebook\.com|whatsapp\.net)$/.test(url.hostname)) {
        throw new ProviderError('Unexpected media address', { kind: 'permanent', code: 'MEDIA_URL' });
      }
      const tooBig = () => new ProviderError('File is too large', { kind: 'permanent', code: 'MEDIA_SIZE' });
      if (Number(info.file_size) > LIMITS.MEDIA_MAX_BYTES) throw tooBig();
      const res = await fetchImpl(url.href, {
        headers: { Authorization: `Bearer ${cfg.accessToken}` }, redirect: 'error', signal: AbortSignal.timeout(cfg.requestTimeoutMs),
      });
      if (!res.ok) throw new ProviderError(`Media download failed (HTTP ${res.status})`, { kind: 'permanent', code: String(res.status) });
      const data = Buffer.from(await res.arrayBuffer());
      if (data.length > LIMITS.MEDIA_MAX_BYTES) throw tooBig();
      return { data, mimeType: String(info.mime_type || '') };
    },
    async uploadMedia({ data, mimeType, name }) {
      assertConfigured();
      const form = new FormData();
      form.set('messaging_product', 'whatsapp');
      form.set('type', mimeType);
      form.set('file', new Blob([data], { type: mimeType }), name);
      const raw = await call('POST', `${cfg.phoneNumberId}/media`, form);
      if (!raw?.id) throw new ProviderError('Meta response did not include a file id', { kind: 'retryable', code: 'NO_MEDIA_ID' });
      return String(raw.id);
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
