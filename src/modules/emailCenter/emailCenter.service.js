import nodemailer from 'nodemailer';
import { getSystemEmailIdentity } from '../../config/systemEmail.js';
import { getMongoDb, getPersistenceMode, mongoCollectionName } from '../../store/persistence.js';
import { writeAudit } from '../../utils/audit.js';
import { AppError } from '../../utils/helpers.js';
import {
  EmailCenterSettings,
  EmailDelivery,
  EmailTemplate,
  EmailTrigger,
} from './emailCenter.model.js';
import { DEFAULT_EMAIL_TEMPLATES, DEFAULT_EMAIL_TRIGGERS } from './emailCenter.defaults.js';

const SETTINGS_ID = 'default';
const EMAIL_LEVELS = ['critical', 'important', 'routine'];
const EMAIL_MODES = ['immediate', 'digest', 'disabled'];
const DIGEST_CADENCES = ['daily', 'weekly', 'monthly'];
const MAX_QUEUE_ATTEMPTS = 3;
const CLEARABLE_STATUSES = ['queued', 'sent', 'failed'];
/** A claim older than this was left by a crashed sender, so the email can be deleted. */
const STALE_CLAIM_MS = 15 * 60_000;
const QUEUE_POLL_MS = Math.max(10_000, Number(process.env.EMAIL_QUEUE_POLL_MS) || 60_000);

let pumpTimer = null;
let queueDraining = false;
let testTransportFactory = null;

function getSmtpPassword() {
  // Strip accidental wrapping quotes from .env (e.g. SMTP_PASS="p@ss#1").
  // Unquoted values with # are truncated by dotenv — keep passwords quoted on the VPS.
  return String(process.env.SMTP_PASS || process.env.EMAIL_SMTP_PASSWORD || '')
    .trim()
    .replace(/^['"]|['"]$/g, '');
}

function normalizeEmail(value) {
  return String(value || '').trim().toLowerCase();
}

function uniqueEmails(values = []) {
  return [...new Set((Array.isArray(values) ? values : [values]).map(normalizeEmail).filter(Boolean))];
}

function interpolate(template, data = {}) {
  return String(template || '').replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_m, key) => {
    const value = key.split('.').reduce((acc, part) => (acc == null ? '' : acc[part]), data);
    return value == null ? '' : String(value);
  });
}

function utcDayStartIso(now = new Date()) {
  const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0, 0));
  return day.toISOString();
}

function utcTomorrowStartIso(now = new Date()) {
  const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0, 0));
  return day.toISOString();
}

function buildTransportConfig() {
  const port = Number(process.env.EMAIL_SMTP_PORT || 587);
  const security = String(process.env.EMAIL_SMTP_SECURITY || '').trim().toUpperCase();
  const requireTls = String(process.env.EMAIL_SMTP_REQUIRE_TLS || '').toLowerCase() === 'true'
    || security === 'STARTTLS';
  return {
    host: String(process.env.EMAIL_SMTP_HOST || '').trim(),
    port,
    secure: String(process.env.EMAIL_SMTP_SECURE || '').toLowerCase() === 'true' || port === 465,
    requireTls,
    user: String(process.env.EMAIL_SMTP_USER || '').trim(),
    passwordConfigured: Boolean(getSmtpPassword()),
  };
}

function getTransport() {
  const transport = buildTransportConfig();
  if (typeof testTransportFactory === 'function') {
    return testTransportFactory(transport);
  }
  return nodemailer.createTransport({
    host: transport.host,
    port: transport.port,
    secure: transport.secure,
    requireTLS: transport.requireTls,
    auth: transport.user
      ? {
          user: transport.user,
          pass: getSmtpPassword(),
        }
      : undefined,
  });
}

export function setEmailTransportFactoryForTests(factory = null) {
  testTransportFactory = typeof factory === 'function' ? factory : null;
}

export function isEmailTransportConfigured() {
  const transport = buildTransportConfig();
  return Boolean(transport.host && transport.passwordConfigured && getSystemEmailIdentity().fromEmail);
}

export async function ensureEmailCenterDefaults(actor = null) {
  const settings = await EmailCenterSettings.findOne({ _id: SETTINGS_ID, isDeleted: false });
  if (!settings) {
    await EmailCenterSettings.create({
      _id: SETTINGS_ID,
      enabled: String(process.env.SMTP_ENABLED || 'false').toLowerCase() === 'true',
      dailyQuota: Math.max(1, Number(process.env.EMAIL_DAILY_QUOTA || 100) || 100),
      digest: {
        daily: true,
        weekly: true,
        monthly: true,
      },
      createdBy: actor?._id || actor?.id || null,
      updatedBy: actor?._id || actor?.id || null,
    });
  }

  for (const row of DEFAULT_EMAIL_TEMPLATES) {
    const existing = await EmailTemplate.findOne({ code: row.code, isDeleted: false });
    if (!existing) {
      await EmailTemplate.create(row);
      continue;
    }
    // Keep seeded system templates aligned with code defaults (copy/branding).
    existing.name = row.name;
    existing.description = row.description;
    existing.category = row.category;
    existing.subject = row.subject;
    existing.html = row.html;
    existing.text = row.text;
    existing.placeholders = Array.isArray(row.placeholders) ? [...row.placeholders] : [];
    existing.isActive = true;
    await existing.save();
  }

  for (const row of DEFAULT_EMAIL_TRIGGERS) {
    const existing = await EmailTrigger.findOne({ code: row.code, isDeleted: false });
    if (!existing) await EmailTrigger.create(row);
  }
}

export async function getEmailCenterSettings() {
  await ensureEmailCenterDefaults();
  const row = await EmailCenterSettings.findOne({ _id: SETTINGS_ID, isDeleted: false });
  const identity = getSystemEmailIdentity();
  const smtp = buildTransportConfig();
  return {
    _id: SETTINGS_ID,
    enabled: row?.enabled === true,
    dailyQuota: Math.max(1, Number(row?.dailyQuota || 100) || 100),
    digest: {
      daily: row?.digest?.daily !== false,
      weekly: row?.digest?.weekly !== false,
      monthly: row?.digest?.monthly !== false,
    },
    adminNotes: String(row?.adminNotes || ''),
    directAdmin: {
      dailyLimit: Math.max(0, Number(row?.directAdmin?.dailyLimit || 0) || 0),
      checkedAt: row?.directAdmin?.checkedAt || null,
      checkedBy: row?.directAdmin?.checkedBy || null,
      notes: String(row?.directAdmin?.notes || ''),
    },
    smtp: {
      configured: isEmailTransportConfigured(),
      host: smtp.host || '',
      port: smtp.port,
      secure: smtp.secure,
      user: smtp.user || '',
      passwordConfigured: smtp.passwordConfigured,
      fromEmail: identity.fromEmail,
      fromName: identity.fromName,
      replyTo: identity.replyTo,
    },
  };
}

export async function updateEmailCenterSettings(input = {}, actor = {}, requestMeta = {}) {
  await ensureEmailCenterDefaults(actor);
  const row = await EmailCenterSettings.findOne({ _id: SETTINGS_ID, isDeleted: false });
  const before = row ? JSON.parse(JSON.stringify(row)) : null;
  row.enabled = input.enabled === true || input.enabled === 'true';
  row.dailyQuota = Math.max(1, Number(input.dailyQuota || row.dailyQuota || 100) || 100);
  row.digest = {
    daily: input.digest?.daily !== false,
    weekly: input.digest?.weekly !== false,
    monthly: input.digest?.monthly !== false,
  };
  row.adminNotes = String(input.adminNotes || '');
  row.directAdmin = {
    dailyLimit: Math.max(0, Number(input.directAdmin?.dailyLimit || 0) || 0),
    checkedAt: input.directAdmin?.checkedAt || null,
    checkedBy: input.directAdmin?.checkedBy || null,
    notes: String(input.directAdmin?.notes || ''),
  };
  row.updatedBy = actor?._id || actor?.id || null;
  await row.save();

  await writeAudit({
    actorId: actor?._id || actor?.id || null,
    actorEmail: actor?.email || null,
    action: 'EMAIL_CENTER.SETTINGS_UPDATE',
    entityType: 'email_center_settings',
    entityId: row._id,
    before,
    after: row,
    ip: requestMeta.ip || null,
    userAgent: requestMeta.userAgent || null,
    source: 'UI',
  });
  return getEmailCenterSettings();
}

export async function listEmailTemplates() {
  await ensureEmailCenterDefaults();
  return EmailTemplate.find({ isDeleted: false }).sort({ code: 1 });
}

export async function updateEmailTemplate(code, input = {}, actor = {}, requestMeta = {}) {
  await ensureEmailCenterDefaults(actor);
  const row = await EmailTemplate.findOne({ code, isDeleted: false });
  if (!row) throw new Error('Email template not found');
  const before = JSON.parse(JSON.stringify(row));
  row.name = String(input.name || row.name || '').trim();
  row.description = String(input.description || row.description || '').trim();
  row.subject = String(input.subject || row.subject || '').trim();
  row.html = String(input.html || row.html || '');
  row.text = String(input.text || row.text || '');
  row.isActive = input.isActive !== false;
  row.updatedBy = actor?._id || actor?.id || null;
  await row.save();
  await writeAudit({
    actorId: actor?._id || actor?.id || null,
    actorEmail: actor?.email || null,
    action: 'EMAIL_CENTER.TEMPLATE_UPDATE',
    entityType: 'email_template',
    entityId: row._id,
    before,
    after: row,
    ip: requestMeta.ip || null,
    userAgent: requestMeta.userAgent || null,
    source: 'UI',
  });
  return row;
}

export async function listEmailTriggers() {
  await ensureEmailCenterDefaults();
  return EmailTrigger.find({ isDeleted: false }).sort({ level: 1, code: 1 });
}

export async function updateEmailTrigger(code, input = {}, actor = {}, requestMeta = {}) {
  await ensureEmailCenterDefaults(actor);
  const row = await EmailTrigger.findOne({ code, isDeleted: false });
  if (!row) throw new Error('Email trigger not found');
  const before = JSON.parse(JSON.stringify(row));
  const level = String(input.level || row.level || 'routine').toLowerCase();
  const emailMode = String(input.emailMode || row.emailMode || 'disabled').toLowerCase();
  const digestCadence = String(input.digestCadence || row.digestCadence || 'daily').toLowerCase();
  row.name = String(input.name || row.name || '').trim();
  row.description = String(input.description || row.description || '').trim();
  row.level = EMAIL_LEVELS.includes(level) ? level : row.level;
  row.emailMode = EMAIL_MODES.includes(emailMode) ? emailMode : row.emailMode;
  row.inAppEnabled = input.inAppEnabled !== false;
  row.emailEnabled = input.emailEnabled === true || input.emailEnabled === 'true';
  row.digestCadence = DIGEST_CADENCES.includes(digestCadence) ? digestCadence : row.digestCadence;
  row.dedupeWindowMinutes = Math.max(1, Number(input.dedupeWindowMinutes || row.dedupeWindowMinutes || 60) || 60);
  row.recipientRule = String(input.recipientRule || row.recipientRule || '').trim() || row.recipientRule;
  row.templateCode = String(input.templateCode || row.templateCode || '').trim() || row.templateCode;
  row.isActive = input.isActive !== false;
  row.updatedBy = actor?._id || actor?.id || null;
  await row.save();
  await writeAudit({
    actorId: actor?._id || actor?.id || null,
    actorEmail: actor?.email || null,
    action: 'EMAIL_CENTER.TRIGGER_UPDATE',
    entityType: 'email_trigger',
    entityId: row._id,
    before,
    after: row,
    ip: requestMeta.ip || null,
    userAgent: requestMeta.userAgent || null,
    source: 'UI',
  });
  return row;
}

export async function renderEmailTemplate(templateCode, payload = {}) {
  await ensureEmailCenterDefaults();
  const template = await EmailTemplate.findOne({ code: templateCode, isDeleted: false, isActive: true });
  if (!template) throw new Error(`Email template not found: ${templateCode}`);
  return {
    template,
    subject: interpolate(template.subject, payload),
    html: interpolate(template.html, payload),
    text: interpolate(template.text, payload),
  };
}

export async function queueEmail({
  triggerCode = '',
  templateCode = '',
  to = [],
  cc = [],
  bcc = [],
  subject = '',
  html = '',
  text = '',
  payload = {},
  dedupeKey = '',
  priority = 'important',
  scheduledFor = null,
  meta = {},
  actor = null,
} = {}) {
  await ensureEmailCenterDefaults(actor);
  const recipients = uniqueEmails(to);
  if (!recipients.length) {
    return { queued: false, skipped: true, reason: 'missing_recipients' };
  }
  if (dedupeKey) {
    // Cleared emails still count: deleting a sent or waiting email must not make it go out again.
    const duplicate = await EmailDelivery.findOne({
      dedupeKey,
      status: { $in: ['queued', 'sending', 'sent'] },
    });
    if (duplicate) {
      return { queued: false, duplicate: true, deliveryId: duplicate._id };
    }
  }

  let rendered = { subject, html, text };
  if (templateCode) {
    rendered = await renderEmailTemplate(templateCode, payload);
  }

  const row = await EmailDelivery.create({
    triggerCode: String(triggerCode || '').trim(),
    templateCode: String(templateCode || '').trim(),
    dedupeKey: String(dedupeKey || '').trim(),
    priority: String(priority || 'important').trim().toLowerCase(),
    status: 'queued',
    to: recipients,
    cc: uniqueEmails(cc),
    bcc: uniqueEmails(bcc),
    subject: String(rendered.subject || subject || '').trim(),
    html: String(rendered.html || html || ''),
    text: String(rendered.text || text || ''),
    payload: payload && typeof payload === 'object' ? payload : {},
    attempts: 0,
    maxAttempts: MAX_QUEUE_ATTEMPTS,
    nextAttemptAt: scheduledFor || new Date().toISOString(),
    scheduledFor: scheduledFor || null,
    meta: meta && typeof meta === 'object' ? meta : {},
    createdBy: actor?._id || actor?.id || null,
    updatedBy: actor?._id || actor?.id || null,
  });
  ensureEmailQueuePump();
  return { queued: true, deliveryId: row._id };
}

export async function countEmailsSentToday(now = new Date()) {
  const start = utcDayStartIso(now);
  // Includes cleared emails: they were sent, so they still use up the daily limit.
  return EmailDelivery.countDocuments({
    status: 'sent',
    sentAt: { $gte: start },
  });
}

export async function sendNow({ to, subject, html, text, replyTo } = {}) {
  if (!isEmailTransportConfigured()) {
    throw new Error('SMTP is not fully configured');
  }
  const identity = getSystemEmailIdentity();
  const transport = getTransport();
  return transport.sendMail({
    from: identity.from,
    replyTo: replyTo || identity.replyTo,
    to,
    subject,
    html,
    text,
  });
}

export async function verifySmtpConnection() {
  if (!isEmailTransportConfigured()) {
    throw new Error('SMTP is not fully configured');
  }
  const transport = getTransport();
  await transport.verify();
  return { ok: true };
}

function createClaimToken() {
  return `claim:${Date.now()}:${Math.random().toString(36).slice(2, 10)}`;
}

async function claimDueDeliveries(limit = 20) {
  const mode = getPersistenceMode();
  const nowIso = new Date().toISOString();
  if (mode === 'mongo') {
    const db = getMongoDb();
    if (!db) return [];
    const col = db.collection(mongoCollectionName('email_deliveries'));
    const claimed = [];
    for (let i = 0; i < limit; i += 1) {
      const claimToken = createClaimToken();
      const result = await col.findOneAndUpdate(
        {
          isDeleted: { $ne: true },
          status: { $in: ['queued', 'failed'] },
          $and: [
            {
              $or: [
                { nextAttemptAt: null },
                { nextAttemptAt: { $lte: nowIso } },
              ],
            },
            {
              $or: [
                { claimToken: null },
                { claimToken: { $exists: false } },
              ],
            },
          ],
        },
        {
          $set: {
            claimToken,
            claimedAt: nowIso,
            updatedAt: nowIso,
          },
        },
        {
          sort: { nextAttemptAt: 1, createdAt: 1 },
          returnDocument: 'after',
        },
      );
      const raw = result?.value || result;
      if (!raw || !raw._id) break;
      // Native Mongo findOneAndUpdate returns a plain doc — wrap so .save() works.
      claimed.push(EmailDelivery._wrap(raw));
    }
    return claimed;
  }

  const rows = await EmailDelivery.find({
    status: { $in: ['queued', 'failed'] },
    isDeleted: false,
  }).sort({ nextAttemptAt: 1, createdAt: 1 }).limit(limit);

  const due = [];
  for (const row of rows) {
    if (row.nextAttemptAt && row.nextAttemptAt > nowIso) continue;
    if (row.claimToken) continue;
    row.claimToken = createClaimToken();
    row.claimedAt = nowIso;
    await row.save();
    due.push(row);
  }
  return due;
}

async function sendDelivery(row) {
  const info = await sendNow({
    to: row.to,
    subject: row.subject,
    html: row.html,
    text: row.text,
  });
  row.status = 'sent';
  row.sentAt = new Date().toISOString();
  row.providerMessageId = String(info?.messageId || '');
  row.lastError = '';
  row.claimToken = null;
  row.claimedAt = null;
  row.updatedBy = 'system:email-queue';
  await row.save({ clearKeys: ['claimToken', 'claimedAt'] });
  return row;
}

export async function processEmailQueue({ limit = 20 } = {}) {
  if (queueDraining) return { skipped: true };
  queueDraining = true;
  try {
    await ensureEmailCenterDefaults();
    const settings = await getEmailCenterSettings();
    const rows = await claimDueDeliveries(limit);

    let processed = 0;
    let sent = 0;
    let failed = 0;
    let deferred = 0;
    const todayCount = await countEmailsSentToday();
    let remaining = Math.max(0, settings.dailyQuota - todayCount);
    const nowIso = new Date().toISOString();

    for (const row of rows) {
      if (!settings.enabled) {
        row.status = 'queued';
        row.lastError = 'Email Centre disabled';
        row.nextAttemptAt = utcTomorrowStartIso();
        row.claimToken = null;
        row.claimedAt = null;
        await row.save({ clearKeys: ['claimToken', 'claimedAt'] });
        deferred += 1;
        continue;
      }
      if (!isEmailTransportConfigured()) {
        row.status = 'failed';
        row.lastError = 'SMTP not configured';
        row.attempts = Number(row.attempts || 0) + 1;
        row.claimToken = null;
        row.claimedAt = null;
        await row.save({ clearKeys: ['claimToken', 'claimedAt'] });
        failed += 1;
        processed += 1;
        continue;
      }
      if (remaining <= 0) {
        row.status = 'queued';
        row.lastError = 'Daily quota reached';
        row.nextAttemptAt = utcTomorrowStartIso();
        row.claimToken = null;
        row.claimedAt = null;
        await row.save({ clearKeys: ['claimToken', 'claimedAt'] });
        deferred += 1;
        continue;
      }

      processed += 1;
      row.status = 'sending';
      row.attempts = Number(row.attempts || 0) + 1;
      await row.save();
      try {
        await sendDelivery(row);
        sent += 1;
        remaining -= 1;
      } catch (error) {
        row.lastError = String(error?.message || error).slice(0, 500);
        row.status = row.attempts >= Math.max(1, Number(row.maxAttempts || MAX_QUEUE_ATTEMPTS))
          ? 'failed'
          : 'queued';
        row.nextAttemptAt = row.status === 'failed'
          ? utcTomorrowStartIso()
          : new Date(Date.now() + row.attempts * 15 * 60 * 1000).toISOString();
        row.claimToken = null;
        row.claimedAt = null;
        await row.save({ clearKeys: ['claimToken', 'claimedAt'] });
        failed += 1;
      }
    }

    return { processed, sent, failed, deferred, dailyQuota: settings.dailyQuota, remaining };
  } finally {
    queueDraining = false;
  }
}

export function ensureEmailQueuePump() {
  if (pumpTimer) return;
  pumpTimer = setInterval(() => {
    void processEmailQueue({ limit: 10 });
  }, QUEUE_POLL_MS);
  if (typeof pumpTimer.unref === 'function') pumpTimer.unref();
  void processEmailQueue({ limit: 10 });
}

export async function getEmailCenterOverview() {
  const [settings, templates, triggers, queued, failed, sent, sentToday, recentFailures, recentQueue] = await Promise.all([
    getEmailCenterSettings(),
    listEmailTemplates(),
    listEmailTriggers(),
    EmailDelivery.countDocuments({ status: 'queued', isDeleted: false }),
    EmailDelivery.countDocuments({ status: 'failed', isDeleted: false }),
    EmailDelivery.countDocuments({ status: 'sent', isDeleted: false }),
    countEmailsSentToday(),
    EmailDelivery.find({ status: 'failed', isDeleted: false }).sort({ updatedAt: -1 }).limit(10),
    EmailDelivery.find({ isDeleted: false }).sort({ createdAt: -1 }).limit(20),
  ]);
  return {
    settings,
    stats: {
      queued,
      failed,
      sent,
      sentToday,
      transportConfigured: isEmailTransportConfigured(),
      pumpActive: Boolean(pumpTimer),
      queueDraining,
    },
    templates,
    triggers,
    recentFailures,
    recentQueue,
  };
}

export async function listEmailDeliveries(query = {}) {
  const filter = { isDeleted: false };
  const status = String(query.status || '').trim().toLowerCase();
  if (status) filter.status = status;
  if (query.failed === '1' || query.failed === 'true') filter.status = 'failed';
  return EmailDelivery.find(filter).sort({ createdAt: -1 }).limit(Math.min(100, Math.max(1, Number(query.limit) || 50)));
}

/**
 * Hides matching emails from Email Centre. An email that is being sent right now is never touched:
 * the check and the update are one database operation, so a sender cannot claim it in between.
 */
async function softDeleteDeliveries(filter, { actorId, reason }) {
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const guarded = {
    ...filter,
    isDeleted: false,
    $or: [{ claimToken: null }, { claimedAt: { $lt: new Date(now - STALE_CLAIM_MS).toISOString() } }],
  };
  const update = {
    $set: {
      isDeleted: true,
      deletedAt: nowIso,
      deletedBy: actorId,
      deletionReason: reason,
      updatedAt: nowIso,
      updatedBy: actorId,
    },
  };
  if (getPersistenceMode() === 'mongo') {
    const result = await getMongoDb()
      .collection(mongoCollectionName('email_deliveries'))
      .updateMany(guarded, update);
    return result.modifiedCount;
  }
  return (await EmailDelivery.updateMany(guarded, update)).modifiedCount;
}

/** Clears every waiting, sent or failed email from Email Centre. */
export async function clearEmailDeliveries({ status, reason = '', actor = null, requestMeta = {} } = {}) {
  const group = String(status || '').trim().toLowerCase();
  if (!CLEARABLE_STATUSES.includes(group)) {
    throw new AppError('Choose waiting, sent or failed emails to clear', 400, 'INVALID_STATUS');
  }
  const actorId = actor?._id || actor?.id || null;
  const deleted = await softDeleteDeliveries({ status: group }, { actorId, reason });
  const remaining = await EmailDelivery.countDocuments({ status: group, isDeleted: false });
  await writeAudit({
    actorId,
    actorEmail: actor?.email || null,
    action: 'EMAIL_CENTER.DELIVERIES_CLEAR',
    entityType: 'email_delivery',
    after: { status: group, deleted },
    reason,
    ip: requestMeta?.ip || null,
    userAgent: requestMeta?.userAgent || null,
    source: 'UI',
  });
  return { status: group, deleted, remaining };
}

export async function deleteEmailDelivery(id, { reason = '', actor = null, requestMeta = {} } = {}) {
  const row = await EmailDelivery.findOne({ _id: String(id || ''), isDeleted: false });
  if (!row) throw new AppError('Email not found. It may already be deleted.', 404, 'NOT_FOUND');
  const actorId = actor?._id || actor?.id || null;
  const deleted = await softDeleteDeliveries({ _id: row._id }, { actorId, reason });
  if (!deleted) {
    throw new AppError('This email is being sent right now. Try again in a moment.', 409, 'EMAIL_SENDING');
  }
  await writeAudit({
    actorId,
    actorEmail: actor?.email || null,
    action: 'EMAIL_CENTER.DELIVERY_DELETE',
    entityType: 'email_delivery',
    entityId: String(row._id),
    before: { status: row.status, to: row.to, subject: row.subject },
    reason,
    ip: requestMeta?.ip || null,
    userAgent: requestMeta?.userAgent || null,
    source: 'UI',
  });
  return { deleted };
}

export async function sendSmtpTest({ to, actor, requestMeta } = {}) {
  const recipient = normalizeEmail(to || actor?.email || '');
  if (!recipient) throw new Error('A recipient email is required');
  await verifySmtpConnection();
  const payload = { sentAt: new Date().toISOString() };
  const rendered = await renderEmailTemplate('smtp-test', payload);
  const info = await sendNow({
    to: recipient,
    subject: rendered.subject,
    html: rendered.html,
    text: rendered.text,
  });
  await writeAudit({
    actorId: actor?._id || actor?.id || null,
    actorEmail: actor?.email || null,
    action: 'EMAIL_CENTER.SMTP_TEST',
    entityType: 'email_center_settings',
    entityId: SETTINGS_ID,
    after: { to: recipient, messageId: info?.messageId || '' },
    ip: requestMeta?.ip || null,
    userAgent: requestMeta?.userAgent || null,
    source: 'UI',
  });
  return { ok: true, to: recipient, messageId: info?.messageId || '' };
}

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function plainTextToHtml(value) {
  return escapeHtml(value).replace(/\r\n|\r|\n/g, '<br />');
}

/**
 * Queue a freeform email to a contact / document party (Document One).
 * Uses Email Centre transport, quota, and Activity log.
 */
export async function composeDirectEmail({
  to,
  subject,
  message,
  recipientName = '',
  contactId = '',
  agreementId = '',
  source = 'contact-directory',
  actor = null,
  requestMeta = {},
  processNow = true,
} = {}) {
  const recipient = normalizeEmail(to);
  if (!recipient || !recipient.includes('@')) {
    throw new Error('A valid recipient email is required');
  }
  const cleanSubject = String(subject || '').trim();
  const cleanMessage = String(message || '').trim();
  if (!cleanSubject) throw new Error('Subject is required');
  if (!cleanMessage) throw new Error('Message is required');
  if (!isEmailTransportConfigured()) {
    throw new Error('SMTP is not fully configured');
  }

  const settings = await getEmailCenterSettings();
  if (!settings.enabled) {
    throw new Error('Email Centre processing is turned off. Turn it on under Email Centre Home first.');
  }

  const displayName = String(recipientName || '').trim() || recipient;
  const senderName = String(actor?.name || actor?.fullName || actor?.email || 'TYLO ONE').trim();
  const payload = {
    subject: cleanSubject,
    title: cleanSubject,
    recipientName: displayName,
    message: cleanMessage,
    messageHtml: plainTextToHtml(cleanMessage),
    senderName,
  };

  const queued = await queueEmail({
    triggerCode: 'document-one-direct',
    templateCode: 'direct-compose',
    to: [recipient],
    subject: cleanSubject,
    payload,
    priority: 'important',
    meta: {
      source: String(source || 'contact-directory').trim() || 'contact-directory',
      contactId: String(contactId || '').trim() || null,
      agreementId: String(agreementId || '').trim() || null,
      composedBy: actor?._id || actor?.id || null,
    },
    actor,
  });

  let queueResult = null;
  if (processNow && queued?.queued) {
    queueResult = await processEmailQueue({ limit: 5 });
  }

  await writeAudit({
    actorId: actor?._id || actor?.id || null,
    actorEmail: actor?.email || null,
    action: 'EMAIL_CENTER.COMPOSE_DIRECT',
    entityType: contactId ? 'contact' : agreementId ? 'agreement' : 'email_delivery',
    entityId: contactId || agreementId || queued?.deliveryId || null,
    after: {
      to: recipient,
      subject: cleanSubject,
      deliveryId: queued?.deliveryId || null,
      source: String(source || 'contact-directory'),
      queue: queueResult
        ? {
            sent: queueResult.sent || 0,
            failed: queueResult.failed || 0,
            deferred: queueResult.deferred || 0,
          }
        : null,
    },
    ip: requestMeta?.ip || null,
    userAgent: requestMeta?.userAgent || null,
    source: 'UI',
  });

  return {
    ok: true,
    to: recipient,
    subject: cleanSubject,
    deliveryId: queued?.deliveryId || null,
    queued: Boolean(queued?.queued),
    queue: queueResult
      ? {
          sent: queueResult.sent || 0,
          failed: queueResult.failed || 0,
          deferred: queueResult.deferred || 0,
        }
      : null,
  };
}

export function resolveEmailNotificationPolicy(level = 'routine') {
  const normalized = String(level || 'routine').toLowerCase();
  if (normalized === 'critical') return { inApp: true, email: 'immediate' };
  if (normalized === 'important') return { inApp: true, email: 'optional' };
  return { inApp: true, email: 'none' };
}
