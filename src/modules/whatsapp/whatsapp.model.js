/**
 * WhatsApp collections (ADR-006) and the settings document.
 * Collections are registered with the persistence layer but all writes go through
 * whatsapp.atomic.js (never the merge-based facade) so state changes are race-free.
 */
import { registerCollection } from '../../store/persistence.js';
import {
  DEFAULT_OPT_IN_KEYWORDS,
  DEFAULT_OPT_OUT_KEYWORDS,
  WA_COLLECTIONS,
} from './whatsapp.constants.js';
import { findById, insertIfAbsent, updateById } from './whatsapp.atomic.js';

for (const name of Object.values(WA_COLLECTIONS)) registerCollection(name);

const SETTINGS_ID = 'default';

export function defaultSettings() {
  return {
    _id: SETTINGS_ID,
    /** Kill switch: business-initiated sending is blocked until an admin enables it. */
    enabled: false,
    defaultCountryCode: '91',
    retentionDays: 180,
    /** Patient Forms hold patients' names and health details, so Zen sends them only once an admin allows it. */
    patientFormsAllowed: false,
    optOutKeywords: [...DEFAULT_OPT_OUT_KEYWORDS],
    optInKeywords: [...DEFAULT_OPT_IN_KEYWORDS],
    updatedBy: null,
  };
}

export async function getSettings() {
  const existing = await findById(WA_COLLECTIONS.SETTINGS, SETTINGS_ID);
  if (existing) return { ...defaultSettings(), ...existing };
  const { doc } = await insertIfAbsent(WA_COLLECTIONS.SETTINGS, defaultSettings());
  return { ...defaultSettings(), ...doc };
}

const EDITABLE = {
  enabled: (v) => typeof v === 'boolean',
  patientFormsAllowed: (v) => typeof v === 'boolean',
  defaultCountryCode: (v) => typeof v === 'string' && /^[1-9]\d{0,3}$/.test(v),
  retentionDays: (v) => Number.isInteger(v) && v >= 30 && v <= 3650,
  optOutKeywords: (v) => Array.isArray(v) && v.length > 0 && v.length <= 50 && v.every((k) => typeof k === 'string' && k.trim()),
  optInKeywords: (v) => Array.isArray(v) && v.length <= 50 && v.every((k) => typeof k === 'string' && k.trim()),
};

/** Validate and apply a settings patch. Throws { code: 'VALIDATION_ERROR', field } on bad input. */
export async function updateSettings(patch = {}, actorId = null) {
  await getSettings();
  const set = {};
  for (const [key, value] of Object.entries(patch || {})) {
    if (!(key in EDITABLE)) continue;
    if (!EDITABLE[key](value)) {
      const err = new Error(`Invalid value for ${key}`);
      err.code = 'VALIDATION_ERROR';
      err.field = key;
      throw err;
    }
    set[key] = Array.isArray(value)
      ? [...new Set(value.map((k) => k.trim().toLowerCase()))]
      : value;
  }
  if (!Object.keys(set).length) return getSettings();
  set.updatedBy = actorId;
  await updateById(WA_COLLECTIONS.SETTINGS, SETTINGS_ID, { set });
  return getSettings();
}
