/**
 * Central TYLO Care outbound identity for system emails.
 * Finance commercial documents keep their own letterhead email.
 */
export const TYLO_SYSTEM_FROM_EMAIL = 'updates@tylocare.com';
export const TYLO_SYSTEM_FROM_NAME = 'Tylo Care';

export function getSystemEmailIdentity() {
  // Prefer EMAIL_SMTP_FROM; accept legacy EMAIL_SMTP_FROM_EMAIL alias.
  // support@tylo.systems is the Support inbox only — not the system From identity.
  const fromEmail =
    String(
      process.env.EMAIL_SMTP_FROM ||
        process.env.EMAIL_SMTP_FROM_EMAIL ||
        TYLO_SYSTEM_FROM_EMAIL,
    )
      .trim() || TYLO_SYSTEM_FROM_EMAIL;
  const fromName = String(process.env.EMAIL_SMTP_FROM_NAME || TYLO_SYSTEM_FROM_NAME).trim()
    || TYLO_SYSTEM_FROM_NAME;
  const replyTo = String(process.env.EMAIL_SMTP_REPLY_TO || fromEmail).trim() || fromEmail;
  return {
    fromEmail,
    fromName,
    replyTo,
    from: `${fromName} <${fromEmail}>`,
  };
}

export function getSystemFromEmail() {
  return getSystemEmailIdentity().fromEmail;
}
