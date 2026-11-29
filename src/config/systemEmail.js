/**
 * Central TYLO Care outbound identity for system emails.
 * Finance commercial documents keep their own letterhead email.
 */
export const TYLO_SYSTEM_FROM_EMAIL = 'updates@tylocare.com';
export const TYLO_SYSTEM_FROM_NAME = 'Tylo Care';

export function getSystemEmailIdentity() {
  const fromEmail = String(process.env.EMAIL_SMTP_FROM || TYLO_SYSTEM_FROM_EMAIL).trim()
    || TYLO_SYSTEM_FROM_EMAIL;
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
