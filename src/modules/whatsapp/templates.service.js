/**
 * Meta message templates: sync from the WABA into whatsapp_templates and validate params
 * before enqueue (ADR-012), so error 132000 is caught in TYLO, not at Meta.
 */
import { WA_COLLECTIONS } from './whatsapp.constants.js';
import { findMany, findOneWhere, insertIfAbsent, updateById, updateWhere } from './whatsapp.atomic.js';
import { getWhatsAppProvider } from './provider/index.js';
import { sha256Hex } from './phone.js';

const POSITIONAL = /\{\{\s*(\d+)\s*\}\}/g;
const NAMED = /\{\{\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\}\}/;

export function templateIdFor(name, language) {
  return `wat_${sha256Hex(`${name}|${language}`).slice(0, 32)}`;
}

/** Highest positional placeholder index in a text ({{1}}..{{n}}); 0 when none. */
export function countPositionalParams(text) {
  let max = 0;
  for (const m of String(text || '').matchAll(POSITIONAL)) max = Math.max(max, Number(m[1]));
  return max;
}

export function analyzeTemplateComponents(components = []) {
  const body = components.find((c) => String(c.type).toUpperCase() === 'BODY');
  const header = components.find((c) => String(c.type).toUpperCase() === 'HEADER');
  const footer = components.find((c) => String(c.type).toUpperCase() === 'FOOTER');
  const buttons = components.find((c) => String(c.type).toUpperCase() === 'BUTTONS');
  const headerFormat = String(header?.format || '').toUpperCase();
  const bodyText = String(body?.text || '');
  const headerText = headerFormat === 'TEXT' ? String(header?.text || '') : '';
  const usesNamedParams = NAMED.test(bodyText) || NAMED.test(headerText);
  const dynamicButtons = (buttons?.buttons || []).filter((b) => /\{\{\s*1\s*\}\}/.test(String(b.url || '')));
  return {
    bodyText,
    headerText,
    headerFormat: headerFormat || null,
    footerText: String(footer?.text || ''),
    bodyParamCount: countPositionalParams(bodyText),
    headerParamCount: countPositionalParams(headerText),
    usesNamedParams,
    /** The fixed start of the one link button whose end changes per message, and its position. */
    linkButton: dynamicButtons.length === 1
      ? { index: buttons.buttons.indexOf(dynamicButtons[0]), base: String(dynamicButtons[0].url).replace(/\{\{\s*1\s*\}\}$/, '') }
      : null,
    /** A picture on top: only system messages, which name the picture, can send these. */
    imageHeader: headerFormat === 'IMAGE',
    /** Text or picture headers and at most one changing link button can be sent. */
    supportedInPhase1: !usesNamedParams
      && (!headerFormat || headerFormat === 'TEXT' || headerFormat === 'IMAGE')
      && dynamicButtons.length <= 1
      && dynamicButtons.every((b) => /\{\{\s*1\s*\}\}$/.test(b.url)),
    buttons: (buttons?.buttons || []).map((b) => ({ type: b.type, text: b.text })),
  };
}

/** Substitute {{n}} with params (1-based). Missing params stay visible as {{n}}. */
export function renderTemplateText(text, params = []) {
  return String(text || '').replace(POSITIONAL, (whole, n) => {
    const v = params[Number(n) - 1];
    return v == null || v === '' ? whole : String(v);
  });
}

export async function syncTemplates({ maxPages = 20 } = {}) {
  const provider = getWhatsAppProvider();
  const seen = new Set();
  let after = '';
  let pages = 0;
  let upserted = 0;
  const now = new Date().toISOString();
  do {
    const { templates, nextCursor } = await provider.listTemplates({ limit: 100, after });
    for (const t of templates) {
      const name = String(t.name || '');
      const language = String(t.language || '');
      if (!name || !language) continue;
      const _id = templateIdFor(name, language);
      seen.add(_id);
      const fields = {
        name,
        language,
        metaId: String(t.id || ''),
        status: String(t.status || '').toUpperCase(),
        category: String(t.category || '').toUpperCase(),
        qualityScore: t.quality_score?.score || null,
        rejectedReason: t.rejected_reason || '',
        components: t.components || [],
        analysis: analyzeTemplateComponents(t.components || []),
        syncedAt: now,
        remoteMissingAt: null,
      };
      const { inserted } = await insertIfAbsent(WA_COLLECTIONS.TEMPLATES, { _id, ...fields });
      if (!inserted) await updateById(WA_COLLECTIONS.TEMPLATES, _id, { set: fields });
      upserted += 1;
    }
    after = nextCursor;
    pages += 1;
  } while (after && pages < maxPages);

  // Templates deleted at Meta: keep the row (history), flag it unusable.
  const { data: all } = await findMany(WA_COLLECTIONS.TEMPLATES, {}, { limit: 5000, withTotal: false });
  const missing = all.filter((t) => !seen.has(t._id) && !t.remoteMissingAt).map((t) => t._id);
  if (missing.length) {
    await updateWhere(WA_COLLECTIONS.TEMPLATES, { _id: { $in: missing } }, { set: { remoteMissingAt: now } });
  }
  return { upserted, missing: missing.length, pages };
}

export async function listTemplates({ status = '' } = {}) {
  const filter = status ? { status: String(status).toUpperCase() } : {};
  const { data } = await findMany(WA_COLLECTIONS.TEMPLATES, filter, { sort: { name: 1, language: 1 }, limit: 1000 });
  return data;
}

export function findTemplate(name, language) {
  return findOneWhere(WA_COLLECTIONS.TEMPLATES, { _id: templateIdFor(name, language) });
}

/** Apply a message_template_status_update webhook. */
export async function applyTemplateStatusUpdate(value = {}) {
  const name = String(value.message_template_name || '');
  const language = String(value.message_template_language || '');
  if (!name || !language) return null;
  return updateById(WA_COLLECTIONS.TEMPLATES, templateIdFor(name, language), {
    set: {
      status: String(value.event || '').toUpperCase(),
      rejectedReason: value.reason && value.reason !== 'NONE' ? String(value.reason) : '',
      statusUpdatedAt: new Date().toISOString(),
    },
  });
}

export function presentTemplate(t) {
  return {
    id: t._id,
    name: t.name,
    language: t.language,
    status: t.status,
    category: t.category,
    qualityScore: t.qualityScore || null,
    rejectedReason: t.rejectedReason || '',
    analysis: t.analysis,
    syncedAt: t.syncedAt,
    usable: t.status === 'APPROVED' && !t.remoteMissingAt && Boolean(t.analysis?.supportedInPhase1) && !t.analysis?.imageHeader,
    remoteMissing: Boolean(t.remoteMissingAt),
  };
}
