/**
 * Send policy (ADR-007 / ADR-008 / ADR-012). Pure functions — no I/O — so every rule is
 * unit-tested and identical for UI sends, campaigns and automations.
 */
import { CHOICE_LIMITS, LIMITS, MESSAGE_TYPE, PURPOSE, RECIPIENT_SOURCE, WA_ERROR } from '../whatsapp.constants.js';
import { renderTemplateText } from '../templates.service.js';

export class PolicyViolation extends Error {
  constructor(code, message, { status = 422, field = null } = {}) {
    super(message);
    this.name = 'PolicyViolation';
    this.code = code;
    this.status = status;
    this.field = field;
  }
}

function deny(code, message) {
  return { allowed: false, code, reason: message };
}

/**
 * @param {object} p
 * @param {object} p.settings          whatsapp_settings
 * @param {object} p.waContact         whatsapp_contacts row
 * @param {boolean} p.windowOpen       24 h service window open for this conversation
 * @param {string} p.recipientSource   directory | inbound | user | external
 * @param {string} p.purpose
 * @param {string} p.type              text | template | image | document
 * @param {object|null} p.template     whatsapp_templates row (type=template)
 * @param {object|null} p.attestation  { basis, evidence } supplied by the sender
 * @param {boolean} p.canSendExternal  actor holds whatsapp:send-external (or is a trusted system caller)
 */
export function evaluateSendPolicy({
  settings,
  waContact,
  windowOpen,
  recipientSource,
  purpose,
  type,
  template = null,
  attestation = null,
  canSendExternal = false,
}) {
  if (!settings?.enabled) {
    return deny(WA_ERROR.DISABLED, 'WhatsApp sending is switched off in WhatsApp Centre settings');
  }
  if (waContact?.erasedAt) {
    return deny(WA_ERROR.ERASED, 'This person asked for their data to be erased; they cannot be messaged');
  }

  // Free-form content is only allowed inside the customer service window (Meta rule).
  if (type !== MESSAGE_TYPE.TEMPLATE && !windowOpen) {
    return deny(
      WA_ERROR.SERVICE_WINDOW_CLOSED,
      'The 24-hour reply window is closed. Send an approved template instead.',
    );
  }

  // Replies inside a window the person opened are always allowed (even after STOP they wrote to us).
  const isServiceReply = windowOpen && purpose === PURPOSE.SERVICE;

  if (purpose === PURPOSE.SERVICE && !windowOpen) {
    return deny(
      WA_ERROR.SERVICE_WINDOW_CLOSED,
      'Service replies need an open 24-hour window. Choose a transactional template instead.',
    );
  }

  if (!isServiceReply && waContact?.optedOut) {
    return deny(WA_ERROR.OPTED_OUT, 'This person opted out of WhatsApp messages');
  }

  if (recipientSource === RECIPIENT_SOURCE.EXTERNAL && !isServiceReply) {
    if (!canSendExternal) {
      return deny(
        WA_ERROR.EXTERNAL_NOT_ALLOWED,
        'This number is not in the Contact Directory. You need the "Send to External Numbers" permission.',
      );
    }
  }

  if (purpose === PURPOSE.MARKETING) {
    const c = waContact?.consents?.marketing;
    if (!c || c.status !== 'granted') {
      return deny(WA_ERROR.CONSENT_REQUIRED, 'Marketing messages need a recorded marketing opt-in');
    }
  } else if (
    recipientSource === RECIPIENT_SOURCE.EXTERNAL
    && !isServiceReply
    && purpose !== PURPOSE.AUTHENTICATION
  ) {
    const recorded = waContact?.consents?.[purpose]?.status === 'granted';
    if (!recorded && !attestation?.basis) {
      return deny(
        WA_ERROR.CONSENT_REQUIRED,
        'Confirm how this person agreed to receive WhatsApp messages before messaging an external number',
      );
    }
  }

  if (type === MESSAGE_TYPE.TEMPLATE) {
    if (!template) return deny(WA_ERROR.TEMPLATE_NOT_FOUND, 'Template not found. Sync templates and try again.');
    if (template.status !== 'APPROVED' || template.remoteMissingAt) {
      return deny(WA_ERROR.TEMPLATE_NOT_APPROVED, `Template "${template.name}" is not approved by Meta`);
    }
    // A utility template sent as marketing is allowed (stricter purpose); the reverse is not.
    if (purpose !== PURPOSE.MARKETING && template.category === 'MARKETING') {
      return deny(
        WA_ERROR.CONSENT_REQUIRED,
        'This is a marketing template. Choose purpose "marketing" (needs marketing opt-in).',
      );
    }
  }

  return { allowed: true, code: null, reason: null };
}

/** Validate and normalise template params against the cached template. Throws PolicyViolation. */
export function validateTemplateParams(template, { params = [], headerParams = [], buttonUrl = '', headerImage = '', card = '' } = {}) {
  const analysis = template?.analysis || {};
  if (!analysis.supportedInPhase1) {
    throw new PolicyViolation(
      WA_ERROR.VALIDATION,
      'This template uses media headers, named variables or several changing buttons, which are not supported yet',
    );
  }
  if (Boolean(analysis.imageHeader) !== /^https?:\/\/\S+$/.test(headerImage)) {
    throw new PolicyViolation(
      WA_ERROR.TEMPLATE_PARAMS_MISMATCH,
      analysis.imageHeader ? `Template "${template.name}" needs the link of its picture` : `Template "${template.name}" has no picture`,
      { field: 'template.headerImage' },
    );
  }
  const picture = headerImage ? { headerImage, ...(card ? { card } : {}) } : {};
  const clean = (list) => (Array.isArray(list) ? list : []).map((v) => String(v ?? '').trim());
  const body = clean(params);
  const header = clean(headerParams);
  if (body.length !== analysis.bodyParamCount || header.length !== analysis.headerParamCount) {
    throw new PolicyViolation(
      WA_ERROR.TEMPLATE_PARAMS_MISMATCH,
      `Template "${template.name}" needs ${analysis.bodyParamCount} body value(s)`
        + (analysis.headerParamCount ? ` and ${analysis.headerParamCount} header value(s)` : ''),
      { field: 'template.params' },
    );
  }
  for (const v of [...body, ...header]) {
    if (!v) throw new PolicyViolation(WA_ERROR.VALIDATION, 'Template values cannot be empty', { field: 'template.params' });
    if (v.length > LIMITS.TEMPLATE_PARAM_MAX) {
      throw new PolicyViolation(WA_ERROR.VALIDATION, 'A template value is too long', { field: 'template.params' });
    }
    // Meta rejects params with newlines/tabs or more than 4 consecutive spaces (error 132018).
    if (/[\n\t]| {5,}/.test(v)) {
      throw new PolicyViolation(
        WA_ERROR.VALIDATION,
        'Template values cannot contain new lines, tabs or more than four spaces in a row',
        { field: 'template.params' },
      );
    }
  }
  const link = analysis.linkButton;
  if (!link) return { params: body, headerParams: header, ...picture };
  // The address is part of the approved template, so a link to any other site cannot be sent with it.
  const url = String(buttonUrl || '');
  const end = url.startsWith(link.base) ? url.slice(link.base.length) : '';
  if (!end || /\s/.test(end)) {
    throw new PolicyViolation(
      WA_ERROR.TEMPLATE_PARAMS_MISMATCH,
      `Template "${template.name}" has a link button that must open ${link.base}…`,
      { field: 'template.buttonUrl' },
    );
  }
  return { params: body, headerParams: header, ...picture, linkButton: { index: link.index, value: end } };
}

/**
 * Buttons or a tap-to-choose list under a text reply (inside the 24-hour window, no template needed).
 *   { buttons: [{ id, title }] }  or  { list: { label, sections: [{ title, rows: [{ id, title, description }] }] } }
 * Throws when WhatsApp would refuse it.
 */
export function checkChoices(choices, text) {
  if (!choices) return null;
  const C = CHOICE_LIMITS;
  const fits = (value, max) => Boolean(String(value || '').trim()) && String(value).length <= max;
  const { buttons, list } = choices;
  const rows = list ? list.sections.flatMap((s) => s.rows) : buttons;
  const ok = list
    ? fits(list.label, C.BUTTON) && rows.length >= 1 && rows.length <= C.ROWS && list.sections.every((s) => fits(s.title, C.SECTION) && s.rows.length)
      && rows.every((r) => fits(r.title, C.ROW_TITLE) && String(r.description || '').length <= C.ROW_DETAIL)
    : rows?.length >= 1 && rows.length <= C.BUTTONS && rows.every((b) => fits(b.title, C.BUTTON)) && text.length <= C.BUTTON_BODY;
  if (!ok || !rows.every((r) => fits(r.id, C.ID)) || new Set(rows.map((r) => r.id)).size !== rows.length) {
    throw new PolicyViolation(WA_ERROR.VALIDATION, 'These reply buttons do not fit WhatsApp limits', { status: 400, field: 'choices' });
  }
  return choices;
}

function interactiveFor(text, { buttons, list }) {
  return list
    ? { type: 'list', body: { text }, action: { button: list.label, sections: list.sections } }
    : { type: 'button', body: { text }, action: { buttons: buttons.map(({ id, title }) => ({ type: 'reply', reply: { id, title } })) } };
}

/** Build the Cloud API request body (without messaging_product/recipient_type). */
export function buildProviderPayload({ toPhone, toUserId = null, type, text, template, contextWamid = null, askNumber = false, choices = null, file = null }) {
  const base = toPhone ? { to: toPhone } : { recipient: toUserId };
  if (contextWamid) base.context = { message_id: contextWamid };
  if (askNumber) {
    return {
      ...base,
      type: 'interactive',
      interactive: { type: 'request_contact_info', body: { text }, action: { name: 'request_contact_info' } },
    };
  }
  if (choices) return { ...base, type: 'interactive', interactive: interactiveFor(text, choices) };
  // The dispatcher uploads the file and puts Meta's id in place of `upload`.
  if (file) {
    return { ...base, type, [type]: { caption: text, ...(type === MESSAGE_TYPE.DOCUMENT ? { filename: file.name } : {}) }, upload: file };
  }
  if (type === MESSAGE_TYPE.TEXT) {
    return { ...base, type: 'text', text: { body: text, preview_url: /https?:\/\//i.test(text) } };
  }
  const components = [];
  if (template.headerImage) {
    components.push({ type: 'header', parameters: [{ type: 'image', image: { link: template.headerImage } }] });
  }
  if (template.headerParams?.length) {
    components.push({ type: 'header', parameters: template.headerParams.map((v) => ({ type: 'text', text: v })) });
  }
  if (template.params?.length) {
    components.push({ type: 'body', parameters: template.params.map((v) => ({ type: 'text', text: v })) });
  }
  if (template.linkButton) {
    components.push({
      type: 'button', sub_type: 'url', index: String(template.linkButton.index), parameters: [{ type: 'text', text: template.linkButton.value }],
    });
  }
  return {
    ...base,
    // The dispatcher puts the first value, the person's name, on this card.
    ...(template.card ? { card: { kind: template.card, name: template.params[0] } } : {}),
    type: 'template',
    template: {
      name: template.name,
      language: { code: template.language },
      ...(components.length ? { components } : {}),
    },
  };
}

/** Human-readable body stored with the message for the thread view. */
export function renderOutboundBody({ type, text, templateDoc, params = [], headerParams = [] }) {
  if (type !== MESSAGE_TYPE.TEMPLATE) return text;
  const a = templateDoc?.analysis || {};
  return [renderTemplateText(a.headerText, headerParams), renderTemplateText(a.bodyText, params), a.footerText]
    .filter(Boolean)
    .join('\n');
}
