import { getWhatsAppConfig } from '../whatsapp.config.js';
import { createMetaCloudClient } from './metaCloudClient.js';
import { createMockProvider } from './mockProvider.js';

let override = null;
let cached = null;
let cachedKey = '';

/** Current provider: test override → env-selected (meta | mock). */
export function getWhatsAppProvider() {
  if (override) return override;
  const cfg = getWhatsAppConfig();
  const key = `${cfg.provider}|${cfg.graphVersion}|${cfg.phoneNumberId}|${cfg.accessToken.slice(-6)}`;
  if (!cached || cachedKey !== key) {
    cached = cfg.provider === 'meta' ? createMetaCloudClient() : createMockProvider();
    cachedKey = key;
  }
  return cached;
}

/** Inject a provider (tests). Pass null to restore env selection. */
export function setWhatsAppProviderForTests(provider) {
  override = provider || null;
}
