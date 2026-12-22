/**
 * Values that must never sit in the Activity Log in full.
 * Secrets are dropped; identity numbers and phones keep only the last 4 characters.
 */
const SECRET_KEY = /(password|passcode|secret|token|otp|pin(code)?hash|apikey|api_key|privatekey|private_key|signature_?key|hash$|^pin$|cookie|authorization)/i;
const PARTIAL_KEY = /(^|_|[a-z])(pan|aadhaar|aadhar|accountnumber|account_number|accountno|bankaccount|ifsc|phone|mobile|whatsapp(number)?|upi)(number|no)?$/i;

function maskPartial(value) {
  const text = String(value ?? '');
  if (!text) return text;
  if (text.length <= 4) return '••••';
  return `${'•'.repeat(Math.min(6, text.length - 4))}${text.slice(-4)}`;
}

export function isSecretKey(key) {
  return SECRET_KEY.test(String(key || '')) && !/^(pincode|pin_code|pinCode)$/i.test(String(key || ''));
}

export function isPartialKey(key) {
  return PARTIAL_KEY.test(String(key || '').replace(/\s+/g, ''));
}

/** Copy of `value` with secrets removed and sensitive numbers partly hidden. */
export function maskAuditValue(value, depth = 0) {
  if (value == null || typeof value !== 'object') return value;
  if (depth > 8) return value;
  if (Array.isArray(value)) return value.map((item) => maskAuditValue(item, depth + 1));
  const out = {};
  for (const [key, val] of Object.entries(value)) {
    if (isSecretKey(key)) {
      out[key] = val == null || val === '' ? val : '[hidden]';
    } else if (isPartialKey(key) && (typeof val === 'string' || typeof val === 'number')) {
      out[key] = maskPartial(val);
    } else {
      out[key] = maskAuditValue(val, depth + 1);
    }
  }
  return out;
}
