/**
 * Local SMTP auth diagnostic — prints host/user/flags only, never the password.
 * Usage: node scripts/smtp-auth-check.mjs
 */
import 'dotenv/config';
import nodemailer from 'nodemailer';

const host = String(process.env.EMAIL_SMTP_HOST || '').trim();
const user = String(process.env.EMAIL_SMTP_USER || '').trim();
const passRaw = String(process.env.SMTP_PASS || process.env.EMAIL_SMTP_PASSWORD || '');
const pass = passRaw.trim().replace(/^['"]|['"]$/g, '');
const port = Number(process.env.EMAIL_SMTP_PORT || 587);
const security = String(process.env.EMAIL_SMTP_SECURITY || '').trim().toUpperCase();
const requireTls =
  String(process.env.EMAIL_SMTP_REQUIRE_TLS || '').toLowerCase() === 'true' ||
  security === 'STARTTLS';
const secure =
  String(process.env.EMAIL_SMTP_SECURE || '').toLowerCase() === 'true' || port === 465;

console.log(
  JSON.stringify(
    {
      host,
      user,
      port,
      secure,
      requireTls,
      enabled: process.env.SMTP_ENABLED,
      passLen: pass.length,
      passHasHashChar: pass.includes('#'),
      rawHadWrappingQuotes: passRaw.trim() !== pass && /^['"]/.test(passRaw.trim()),
    },
    null,
    2,
  ),
);

if (!host || !user || !pass) {
  console.error('Missing EMAIL_SMTP_HOST / EMAIL_SMTP_USER / SMTP_PASS');
  process.exit(1);
}

const transport = nodemailer.createTransport({
  host,
  port,
  secure,
  requireTLS: requireTls,
  auth: { user, pass },
});

try {
  await transport.verify();
  console.log('SMTP verify: OK');
  process.exit(0);
} catch (err) {
  console.error('SMTP verify: FAIL');
  console.error(String(err?.message || err));
  process.exit(2);
}
