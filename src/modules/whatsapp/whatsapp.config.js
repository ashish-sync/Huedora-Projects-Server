/**
 * Environment-backed WhatsApp configuration (ADR-002: secrets live in env only).
 * Read lazily on every call so tests and ops can change env without a restart path.
 */

function str(name, fallback = '') {
  return String(process.env[name] ?? fallback).trim();
}

function int(name, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const n = Number(process.env[name]);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function bool(name, fallback = false) {
  const raw = str(name);
  if (!raw) return fallback;
  return ['1', 'true', 'yes', 'on'].includes(raw.toLowerCase());
}

export function isProduction() {
  return str('NODE_ENV', 'development') === 'production';
}

export function getWhatsAppConfig() {
  const provider = str('WHATSAPP_PROVIDER', '').toLowerCase()
    || (str('WHATSAPP_ACCESS_TOKEN') ? 'meta' : 'mock');
  return {
    provider: provider === 'meta' ? 'meta' : 'mock',
    graphVersion: str('WHATSAPP_GRAPH_VERSION', 'v23.0'),
    graphBaseUrl: str('WHATSAPP_GRAPH_BASE_URL', 'https://graph.facebook.com'),
    accessToken: str('WHATSAPP_ACCESS_TOKEN'),
    phoneNumberId: str('WHATSAPP_PHONE_NUMBER_ID'),
    wabaId: str('WHATSAPP_WABA_ID'),
    appSecret: str('WHATSAPP_APP_SECRET'),
    verifyToken: str('WHATSAPP_VERIFY_TOKEN'),
    /** Dedicated number whose inbound texts go to the Camp One ingest bot (ADR-005). */
    campIngestPhoneNumberId: str('WHATSAPP_CAMP_INGEST_PHONE_NUMBER_ID'),
    allowUnsignedWebhooks: !isProduction() && bool('WHATSAPP_WEBHOOK_ALLOW_UNSIGNED', false),
    requestTimeoutMs: int('WHATSAPP_REQUEST_TIMEOUT_MS', 15_000, { min: 1000, max: 60_000 }),
    dispatchPollMs: int('WHATSAPP_DISPATCH_POLL_MS', 2000, { min: 250, max: 60_000 }),
    dispatchBatch: int('WHATSAPP_DISPATCH_BATCH', 20, { min: 1, max: 200 }),
    dispatchConcurrency: int('WHATSAPP_DISPATCH_CONCURRENCY', 4, { min: 1, max: 32 }),
    piiPepper: str('WHATSAPP_PII_PEPPER'),
    pumpEnabled: bool('WHATSAPP_PUMP_ENABLED', true),
    /** Drain right after enqueue (default). Tests turn it off to control timing. */
    autoKick: bool('WHATSAPP_AUTO_KICK', true),
  };
}

/** True when real Meta credentials are present for sending. */
export function isMetaConfigured(cfg = getWhatsAppConfig()) {
  return Boolean(cfg.accessToken && cfg.phoneNumberId);
}

/** Non-secret summary for the health/settings API. Never return secrets. */
export function describeWhatsAppConfig(cfg = getWhatsAppConfig()) {
  return {
    provider: cfg.provider,
    graphVersion: cfg.graphVersion,
    phoneNumberId: cfg.phoneNumberId ? `…${cfg.phoneNumberId.slice(-4)}` : '',
    accessTokenConfigured: Boolean(cfg.accessToken),
    wabaConfigured: Boolean(cfg.wabaId),
    appSecretConfigured: Boolean(cfg.appSecret),
    verifyTokenConfigured: Boolean(cfg.verifyToken),
    piiPepperConfigured: Boolean(cfg.piiPepper),
    campIngestRouting: Boolean(cfg.campIngestPhoneNumberId),
    unsignedWebhooksAllowed: cfg.allowUnsignedWebhooks,
    webhookPath: '/api/v1/whatsapp/webhook',
  };
}
