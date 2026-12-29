import nodemailer from 'nodemailer';
import { getSystemEmailIdentity } from '../../config/systemEmail.js';
import {
  deleteDocument,
  getMongoDb,
  getPersistenceMode,
  mongoCollectionName,
  queryCollection,
} from '../../store/persistence.js';
import { writeAudit } from '../../utils/audit.js';
import { AppError } from '../../utils/helpers.js';
import {
  EmailAttachment,
  EmailCenterSettings,
  EmailDelivery,
  EmailTemplate,
  EmailTrigger,
} from './emailCenter.model.js';
import { DEFAULT_EMAIL_TEMPLATES, DEFAULT_EMAIL_TRIGGERS } from './emailCenter.defaults.js';
import { formatDateTime } from '../../utils/dateFormat.js';
import { inlineImagesFor } from './emailImages.js';
import { withLetterhead } from './emailLayout.js';

const SETTINGS_ID = 'default';
const MAX_QUEUE_ATTEMPTS = 3;
/** Most mail servers refuse emails over about 10 MB, and a file grows by a third when emailed. */
export const MAX_ATTACHMENT_BYTES = 7 * 1024 * 1024;
const ATTACHMENT_KEEP_MS = 30 * 24 * 60 * 60_000;
const CLEARABLE_STATUSES = ['queued', 'sent', 'failed', 'cancelled'];
export const HOLD_DEFAULTS = Object.freeze({ mis: 15, direct: 2 });
const MAX_HOLD_MINUTES = 60;
/** Emails a person sends to a client by hand. A client MIS sets its own time; nothing else is held. */
const HELD_RULES = ['document-one-direct', 'document-one-envelope', 'email-correction'];
/** A claim older than this was left by a crashed sender, so the email can be deleted. */
const STALE_CLAIM_MS = 15 * 60_000;
/** When an email that will not be tried again is next due. */
export const NO_MORE_ATTEMPTS = '9999-12-31T00:00:00.000Z';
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

function holdMinutes(value, fallback) {
  const minutes = Number(value ?? fallback);
  return Number.isInteger(minutes) && minutes >= 0 && minutes <= MAX_HOLD_MINUTES ? minutes : fallback;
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
    hold: {
      mis: holdMinutes(row?.hold?.mis, HOLD_DEFAULTS.mis),
      direct: holdMinutes(row?.hold?.direct, HOLD_DEFAULTS.direct),
    },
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
  row.hold = {
    mis: holdMinutes(input.hold?.mis ?? row.hold?.mis, HOLD_DEFAULTS.mis),
    direct: holdMinutes(input.hold?.direct ?? row.hold?.direct, HOLD_DEFAULTS.direct),
  };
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

const WORDING = ['subject', 'html', 'text'];
const PLACEHOLDER = /\{\{\s*([\w.]+)\s*\}\}/g;

/** Why this wording cannot be used, or ''. */
function wordingProblem(template, wording) {
  const labels = { subject: 'The subject', html: 'The HTML version', text: 'The plain-text version' };
  for (const field of WORDING) {
    const value = String(wording[field] || '');
    if (!value.trim()) return `${labels[field]} cannot be empty`;
    const used = [...value.matchAll(PLACEHOLDER)].map((m) => m[1]);
    const unknown = used.find((name) => !template.placeholders.includes(name));
    if (unknown) return `${labels[field]} uses {{${unknown}}}, which this email does not have`;
    const missing = (template.required?.[field] || []).find((name) => !used.includes(name));
    if (missing) return `${labels[field]} must keep {{${missing}}}, or the email would not make sense`;
  }
  return '';
}

/** Only edited wording is stored. Everything else comes from DEFAULT_EMAIL_TEMPLATES, so it improves with each release. */
export async function listEmailTemplates() {
  const stored = await EmailTemplate.find({ isDeleted: false, customized: true });
  return DEFAULT_EMAIL_TEMPLATES.map((template) => {
    const own = stored.find((row) => row.code === template.code);
    // Wording that a later release made unusable falls back to the original, so the email still goes out.
    if (!own || wordingProblem(template, own)) return { ...template, customized: false };
    return { ...template, subject: own.subject, html: own.html, text: own.text, customized: true };
  });
}

async function saveWording(code, wording, actor, requestMeta) {
  const current = (await listEmailTemplates()).find((t) => t.code === code);
  const original = DEFAULT_EMAIL_TEMPLATES.find((t) => t.code === code);
  if (!current) throw new AppError('Email template not found', 404, 'NOT_FOUND');
  const next = Object.fromEntries(WORDING.map((field) => [field, String(wording(original, current)[field] ?? '')]));
  const problem = wordingProblem(original, next);
  if (problem) throw new AppError(problem, 400, 'VALIDATION_ERROR');

  const actorId = actor?._id || actor?.id || null;
  const row = (await EmailTemplate.findOne({ code, isDeleted: false }))
    || (await EmailTemplate.create({ code, createdBy: actorId }));
  Object.assign(row, next, {
    name: original.name,
    customized: WORDING.some((field) => next[field] !== original[field]),
    updatedBy: actorId,
  });
  await row.save();
  const snapshot = (t) => Object.fromEntries(WORDING.map((field) => [field, t[field]]));
  await writeAudit({
    actorId,
    actorEmail: actor?.email || null,
    action: 'EMAIL_CENTER.TEMPLATE_UPDATE',
    entityType: 'email_template',
    entityId: row._id,
    before: snapshot(current),
    after: snapshot(next),
    ip: requestMeta.ip || null,
    userAgent: requestMeta.userAgent || null,
    source: 'UI',
  });
  return { ...original, ...next, customized: row.customized };
}

export function updateEmailTemplate(code, input = {}, actor = {}, requestMeta = {}) {
  return saveWording(code, (_original, current) => ({ ...current, ...input }), actor, requestMeta);
}

export function restoreEmailTemplate(code, actor = {}, requestMeta = {}) {
  return saveWording(code, (original) => original, actor, requestMeta);
}

/** The rules with their switches. A rule nobody has switched is on. */
export async function listEmailTriggers() {
  const stored = await EmailTrigger.find({ isDeleted: false });
  const switches = new Map(stored.map((row) => [row.code, row.emailEnabled]));
  return DEFAULT_EMAIL_TRIGGERS.map((rule) => ({
    ...rule,
    emailEnabled: rule.alwaysOn === true || switches.get(rule.code) !== false,
  }));
}

export async function isEmailRuleOn(code) {
  const rule = (await listEmailTriggers()).find((t) => t.code === code);
  return rule ? rule.emailEnabled : true;
}

/** Turns the emails of one rule on or off. */
export async function updateEmailTrigger(code, input = {}, actor = {}, requestMeta = {}) {
  const rule = (await listEmailTriggers()).find((t) => t.code === code);
  if (!rule) throw new AppError('Email rule not found', 404, 'NOT_FOUND');
  if (typeof input.emailEnabled !== 'boolean') {
    throw new AppError('Choose on or off for this rule', 400, 'VALIDATION_ERROR');
  }
  if (rule.alwaysOn && !input.emailEnabled) {
    throw new AppError('This email is always on, so nobody is locked out of their account', 400, 'RULE_ALWAYS_ON');
  }
  const actorId = actor?._id || actor?.id || null;
  const row = (await EmailTrigger.findOne({ code, isDeleted: false }))
    || (await EmailTrigger.create({ code, name: rule.name, createdBy: actorId }));
  row.emailEnabled = input.emailEnabled;
  row.updatedBy = actorId;
  await row.save();
  await writeAudit({
    actorId,
    actorEmail: actor?.email || null,
    action: 'EMAIL_CENTER.TRIGGER_UPDATE',
    entityType: 'email_trigger',
    entityId: row._id,
    before: { name: rule.name, emailEnabled: rule.emailEnabled },
    after: { name: rule.name, emailEnabled: row.emailEnabled },
    ip: requestMeta.ip || null,
    userAgent: requestMeta.userAgent || null,
    source: 'UI',
  });
  return { ...rule, emailEnabled: row.emailEnabled };
}

export async function renderEmailTemplate(templateCode, payload = {}) {
  const template = (await listEmailTemplates()).find((t) => t.code === templateCode);
  if (!template) throw new Error(`Email template not found: ${templateCode}`);
  return {
    template,
    subject: interpolate(template.subject, payload),
    html: interpolate(template.html, payload),
    text: interpolate(template.text, payload),
  };
}

/** Saves files for a waiting email and returns what the email record keeps about them. */
async function storeAttachments(files = []) {
  if (!files.length) return [];
  const total = files.reduce((sum, file) => sum + file.content.length, 0);
  if (total > MAX_ATTACHMENT_BYTES) {
    throw new AppError('The attached files are too large to email', 400, 'ATTACHMENT_TOO_LARGE');
  }
  await purgeOldAttachments();
  const saved = [];
  for (const { filename, contentType, content } of files) {
    const row = await EmailAttachment.create({ contentBase64: Buffer.from(content).toString('base64') });
    saved.push({ id: row._id, filename, contentType, size: content.length });
  }
  return saved;
}

async function removeAttachments(attachments = []) {
  for (const { id } of attachments || []) await deleteDocument('email_attachments', id);
}

/** Files of emails that were cleared or never went out. */
async function purgeOldAttachments(now = Date.now()) {
  const { data } = await queryCollection('email_attachments', {
    filter: { createdAt: { $lt: new Date(now - ATTACHMENT_KEEP_MS).toISOString() } },
    projection: { _id: 1 },
    count: false,
  });
  await removeAttachments((data || []).map((row) => ({ id: row._id })));
}

/** An email is never sent without its file: a missing one is an error. */
async function loadAttachments(attachments = []) {
  const files = [];
  for (const { id, filename, contentType } of attachments || []) {
    const row = await EmailAttachment.findOne({ _id: id });
    if (!row?.contentBase64) throw new Error(`The attached file ${filename} is no longer available`);
    files.push({ filename, contentType, content: Buffer.from(row.contentBase64, 'base64') });
  }
  return files;
}

export async function queueEmail({
  triggerCode = '',
  templateCode = '',
  to = [],
  cc = [],
  bcc = [],
  fromName = '',
  replyTo = '',
  attachments = [],
  subject = '',
  html = '',
  text = '',
  payload = {},
  dedupeKey = '',
  priority = 'important',
  scheduledFor = null,
  /** When it may leave. Left out, a client email sent by hand waits the time set in Settings. */
  heldUntil = undefined,
  inReplyTo = '',
  expiresAt = null,
  meta = {},
  actor = null,
} = {}) {
  await ensureEmailCenterDefaults(actor);
  const recipients = uniqueEmails(to);
  if (!recipients.length) {
    return { queued: false, skipped: true, reason: 'missing_recipients' };
  }
  if (triggerCode && !(await isEmailRuleOn(triggerCode))) {
    return { queued: false, skipped: true, reason: 'rule_off' };
  }
  if (dedupeKey) {
    // Cleared emails still count: deleting a sent or waiting email must not make it go out again.
    const duplicate = await EmailDelivery.findOne({
      dedupeKey,
      status: { $in: ['queued', 'sending', 'sent', 'cancelled'] },
    });
    if (duplicate) {
      return { queued: false, duplicate: true, deliveryId: duplicate._id };
    }
  }

  let rendered = { subject, html, text };
  if (templateCode) {
    rendered = await renderEmailTemplate(templateCode, payload);
  }

  let held = heldUntil || null;
  if (heldUntil === undefined && HELD_RULES.includes(triggerCode)) {
    const { hold } = await getEmailCenterSettings();
    if (hold.direct) held = new Date(Date.now() + hold.direct * 60_000).toISOString();
  }

  const storedAttachments = await storeAttachments(attachments);
  const row = await EmailDelivery.create({
    triggerCode: String(triggerCode || '').trim(),
    templateCode: String(templateCode || '').trim(),
    dedupeKey: String(dedupeKey || '').trim(),
    priority: String(priority || 'important').trim().toLowerCase(),
    status: 'queued',
    to: recipients,
    cc: uniqueEmails(cc),
    bcc: uniqueEmails(bcc),
    fromName: String(fromName || '').trim(),
    replyTo: normalizeEmail(replyTo),
    attachments: storedAttachments,
    subject: String(rendered.subject || subject || '').trim(),
    html: withLetterhead({ html: rendered.html || html, text: rendered.text || text, subject: rendered.subject || subject }),
    text: String(rendered.text || text || ''),
    payload: payload && typeof payload === 'object' ? payload : {},
    attempts: 0,
    maxAttempts: MAX_QUEUE_ATTEMPTS,
    nextAttemptAt: held || scheduledFor || new Date().toISOString(),
    scheduledFor: scheduledFor || null,
    heldUntil: held,
    inReplyTo: String(inReplyTo || ''),
    expiresAt: expiresAt || null,
    meta: meta && typeof meta === 'object' ? meta : {},
    createdBy: actor?._id || actor?.id || null,
    updatedBy: actor?._id || actor?.id || null,
  });
  ensureEmailQueuePump();
  return { queued: true, deliveryId: row._id, heldUntil: held };
}

export async function countEmailsSentToday(now = new Date()) {
  const start = utcDayStartIso(now);
  // Includes cleared emails: they were sent, so they still use up the daily limit.
  return EmailDelivery.countDocuments({
    status: 'sent',
    sentAt: { $gte: start },
  });
}

export async function sendNow({
  to, cc = [], bcc = [], subject, html, text, replyTo, fromName = '', attachments = [], inReplyTo = '',
} = {}) {
  if (!isEmailTransportConfigured()) {
    throw new Error('SMTP is not fully configured');
  }
  const identity = getSystemEmailIdentity();
  const transport = getTransport();
  const designed = withLetterhead({ html, text, subject });
  const files = [...(attachments || []), ...(await inlineImagesFor(designed))];
  return transport.sendMail({
    from: fromName ? { name: fromName, address: identity.fromEmail } : identity.from,
    replyTo: replyTo || identity.replyTo,
    to,
    ...(cc?.length ? { cc } : {}),
    ...(bcc?.length ? { bcc } : {}),
    ...(files.length ? { attachments: files } : {}),
    ...(inReplyTo ? { inReplyTo, references: inReplyTo } : {}),
    subject,
    html: designed,
    text,
  });
}

/**
 * Sends right away, even while Email Centre is paused, and records it in Activity with the `hide`
 * values in place of the real ones. Admins can read every email there, so a private link must not be kept.
 */
export async function sendPrivateEmail({ triggerCode, templateCode, to, payload = {}, hide = {}, meta = {} }) {
  const real = await renderEmailTemplate(templateCode, payload);
  const shown = await renderEmailTemplate(templateCode, { ...payload, ...hide });
  let info = null;
  let lastError = '';
  try {
    info = await sendNow({ to, subject: real.subject, html: real.html, text: real.text });
  } catch (error) {
    lastError = String(error?.message || error).slice(0, 500);
  }
  await EmailDelivery.create({
    triggerCode,
    templateCode,
    priority: 'critical',
    status: lastError ? 'failed' : 'sent',
    to: uniqueEmails(to),
    subject: shown.subject,
    html: shown.html,
    text: shown.text,
    attempts: 1,
    maxAttempts: 1,
    // The queue must never retry the recorded copy: it has no working link.
    nextAttemptAt: NO_MORE_ATTEMPTS,
    sentAt: lastError ? null : new Date().toISOString(),
    providerMessageId: String(info?.messageId || ''),
    lastError,
    meta,
  });
  return { sent: !lastError };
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
  // A dated email still waiting but claimed long ago: the server restarted before sending it ('sending' starts later).
  // Undated ones left behind stay put, so old mail never goes out by surprise.
  const staleIso = new Date(Date.now() - STALE_CLAIM_MS).toISOString();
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
                { claimedAt: { $lt: staleIso }, expiresAt: { $ne: null } },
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
    if (row.claimToken && !(row.expiresAt && row.claimedAt < staleIso)) continue;
    row.claimToken = createClaimToken();
    row.claimedAt = nowIso;
    await row.save();
    due.push(row);
  }
  return due;
}

/** Puts an email back for later, or gives up on a dated one that is out of attempts or would go out too late. */
async function putBack(row, { status, nextAttemptAt }) {
  const giveUp = row.expiresAt && (status === 'failed' || nextAttemptAt > row.expiresAt);
  row.status = giveUp ? 'failed' : status;
  row.nextAttemptAt = giveUp ? NO_MORE_ATTEMPTS : nextAttemptAt;
  row.claimToken = null;
  row.claimedAt = null;
  await row.save({ clearKeys: ['claimToken', 'claimedAt'] });
}

async function sendDelivery(row) {
  const info = await sendNow({
    to: row.to,
    cc: row.cc,
    bcc: row.bcc,
    fromName: row.fromName,
    replyTo: row.replyTo,
    attachments: await loadAttachments(row.attachments),
    inReplyTo: row.inReplyTo,
    subject: row.subject,
    html: row.html,
    text: row.text,
  });
  row.status = 'sent';
  row.sentAt = new Date().toISOString();
  row.providerMessageId = String(info?.messageId || '');
  row.rejected = uniqueEmails(info?.rejected || []);
  row.lastError = '';
  row.claimToken = null;
  row.claimedAt = null;
  row.updatedBy = 'system:email-queue';
  await row.save({ clearKeys: ['claimToken', 'claimedAt'] });
  // The email is out: a failure to tidy up must not make it look unsent and go out twice.
  await removeAttachments(row.attachments).catch(() => {});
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

    for (const row of rows) {
      // Another process may have taken over a claim this old.
      if (row.expiresAt && Date.now() - Date.parse(row.claimedAt) > STALE_CLAIM_MS) continue;
      if (row.expiresAt && row.expiresAt < new Date().toISOString()) {
        row.lastError = row.lastError || 'Not sent in time';
        await putBack(row, { status: 'failed', nextAttemptAt: row.expiresAt });
        failed += 1;
        continue;
      }
      if (!settings.enabled) {
        row.lastError = 'Email Centre disabled';
        await putBack(row, { status: 'queued', nextAttemptAt: utcTomorrowStartIso() });
        deferred += 1;
        continue;
      }
      if (!isEmailTransportConfigured()) {
        row.lastError = 'SMTP not configured';
        row.attempts = Number(row.attempts || 0) + 1;
        await putBack(row, { status: 'failed', nextAttemptAt: row.nextAttemptAt });
        failed += 1;
        processed += 1;
        continue;
      }
      if (remaining <= 0) {
        row.lastError = 'Daily quota reached';
        await putBack(row, { status: 'queued', nextAttemptAt: utcTomorrowStartIso() });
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
        const outOfAttempts = row.attempts >= Math.max(1, Number(row.maxAttempts || MAX_QUEUE_ATTEMPTS));
        await putBack(row, outOfAttempts
          ? { status: 'failed', nextAttemptAt: utcTomorrowStartIso() }
          : { status: 'queued', nextAttemptAt: new Date(Date.now() + row.attempts * 15 * 60 * 1000).toISOString() });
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
  const [settings, templates, triggers, queued, held, failed, sent, cancelled, sentToday, recentFailures, recentQueue] = await Promise.all([
    getEmailCenterSettings(),
    listEmailTemplates(),
    listEmailTriggers(),
    EmailDelivery.countDocuments({ status: 'queued', isDeleted: false }),
    EmailDelivery.countDocuments({ status: 'queued', isDeleted: false, heldUntil: { $gt: new Date().toISOString() } }),
    EmailDelivery.countDocuments({ status: 'failed', isDeleted: false }),
    EmailDelivery.countDocuments({ status: 'sent', isDeleted: false }),
    EmailDelivery.countDocuments({ status: 'cancelled', isDeleted: false }),
    countEmailsSentToday(),
    EmailDelivery.find({ status: 'failed', isDeleted: false }).sort({ updatedAt: -1 }).limit(10),
    EmailDelivery.find({ isDeleted: false }).sort({ createdAt: -1 }).limit(20),
  ]);
  return {
    settings,
    stats: {
      queued,
      held,
      failed,
      sent,
      cancelled,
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
 * Changes matching emails, except one that is being sent right now: the check and the update are one
 * database operation, so a sender cannot claim it in between. Returns how many changed.
 */
async function updateUnclaimed(filter, fields) {
  const now = Date.now();
  const guarded = {
    ...filter,
    isDeleted: false,
    $or: [{ claimToken: null }, { claimedAt: { $lt: new Date(now - STALE_CLAIM_MS).toISOString() } }],
  };
  const update = { $set: { ...fields, updatedAt: new Date(now).toISOString() } };
  if (getPersistenceMode() === 'mongo') {
    const result = await getMongoDb()
      .collection(mongoCollectionName('email_deliveries'))
      .updateMany(guarded, update);
    return result.modifiedCount;
  }
  return (await EmailDelivery.updateMany(guarded, update)).modifiedCount;
}

/** Hides matching emails from Email Centre. */
function softDeleteDeliveries(filter, { actorId, reason }) {
  return updateUnclaimed(filter, {
    isDeleted: true, deletedAt: new Date().toISOString(), deletedBy: actorId, deletionReason: reason, updatedBy: actorId,
  });
}

/** Takes back emails that have not started sending yet. They stay in Activity as cancelled. Returns how many. */
export async function cancelQueuedEmails(ids = [], { actor = null, reason = '' } = {}) {
  if (!ids.length) return 0;
  const actorId = actor?._id || actor?.id || null;
  return updateUnclaimed({ _id: { $in: ids }, status: 'queued' }, {
    status: 'cancelled',
    cancelledAt: new Date().toISOString(),
    cancelledBy: actorId,
    cancelReason: reason,
    nextAttemptAt: NO_MORE_ATTEMPTS,
    lastError: '',
    updatedBy: actorId,
  });
}

/** Lets emails on hold leave now. Returns how many. */
export async function releaseHeldEmails(ids = [], { actor = null } = {}) {
  if (!ids.length) return 0;
  const nowIso = new Date().toISOString();
  return updateUnclaimed({ _id: { $in: ids }, status: 'queued', heldUntil: { $gt: nowIso } }, {
    heldUntil: null,
    nextAttemptAt: nowIso,
    updatedBy: actor?._id || actor?.id || null,
  });
}

/** Clears every waiting, sent or failed email from Email Centre. */
export async function clearEmailDeliveries({ status, reason = '', actor = null, requestMeta = {} } = {}) {
  const group = String(status || '').trim().toLowerCase();
  if (!CLEARABLE_STATUSES.includes(group)) {
    throw new AppError('Choose waiting, sent, failed or cancelled emails to clear', 400, 'INVALID_STATUS');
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
  const payload = { sentAt: formatDateTime(new Date()) };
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

  if (!(await isEmailRuleOn('document-one-direct'))) {
    throw new AppError('Direct emails are turned off in Email Centre > Notification rules', 400, 'EMAIL_RULE_OFF');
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
    heldUntil: queued?.heldUntil || null,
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
