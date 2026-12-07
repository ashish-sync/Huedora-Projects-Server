/**
 * Client Master / Camp Programme Config — Service Model → device allocation.
 * A Camp One camp requires Tylo devices only for:
 *   HCW + Device (Light Device)
 *   HCW + Device (Heavy Device)
 * HCW Only / Rented are non-device. device_only is reserved for Client One booking.
 */

export const DEVICE_SERVICE_MODELS = Object.freeze({
  HCW_AND_DEVICE: 'hcw_and_device',
  HCW_ONLY: 'hcw_only',
  DEVICE_ONLY: 'device_only',
  NEITHER: 'neither',
});

/**
 * @param {string} raw Client Master `campType` (Service Model label)
 * @returns {string} canonical service model key
 */
export function canonicalizeClientMasterServiceModel(raw) {
  const text = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\s+/g, ' ');
  if (!text) return '';

  if (
    text === 'hcw + device (light device)'
    || text === 'hcw + device (heavy device)'
    || /^hcw\s*\+\s*device/.test(text)
  ) {
    return DEVICE_SERVICE_MODELS.HCW_AND_DEVICE;
  }
  if (
    text === 'hcw only'
    || text === 'hcw_only'
    || text === 'hcw-only'
    || text.startsWith('hcw only')
    || text.startsWith('hcw-only')
    || text === 'no device'
  ) {
    return DEVICE_SERVICE_MODELS.HCW_ONLY;
  }
  if (text === 'rented') {
    return DEVICE_SERVICE_MODELS.HCW_ONLY;
  }
  if (text === 'device only' || text === 'device_only') {
    return DEVICE_SERVICE_MODELS.DEVICE_ONLY;
  }
  return DEVICE_SERVICE_MODELS.NEITHER;
}

/** True when Camp One / booking must allocate Tylo devices for this camp. */
export function campRequiresDeviceAllocation(camp = {}) {
  const model = String(camp?.serviceModelCanonical || '').trim();
  return (
    model === DEVICE_SERVICE_MODELS.HCW_AND_DEVICE
    || model === DEVICE_SERVICE_MODELS.DEVICE_ONLY
  );
}
