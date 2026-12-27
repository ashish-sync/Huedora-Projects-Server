/**
 * The one look of every TYLO ONE email: a white letterhead with the Tylo Care logo, thin-ruled tables and a blue button.
 * New emails: build them with emailHtml(). Anything sent without it gets the letterhead from withLetterhead().
 * Everything is inline because many mail apps drop <style>; the <style> only rearranges the email on phones.
 */

/**
 * Set on every cell: many mail apps drop styles from the page and body.
 * Text comes in four sizes only: 24 title and figures, 18 headings, 15 text and tables, 13 labels and notes.
 */
export const FONT = "font-family:'Segoe UI',-apple-system,Roboto,Arial,sans-serif;";
export const INK = '#0B2239';
export const MUTED_INK = '#51647A';
export const RULE = '#D5DDE5';
/** The blue of the logo: top line, buttons and links. */
export const BRAND = '#1B2FA6';
/** Amber always means "needs attention" and teal "on track"; nothing else uses them. */
export const ATTENTION = '#D9730D';
export const ATTENTION_TEXT = '#9A4A00';
export const ON_TRACK = '#147370';

const ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ENTITIES[c]);

/** `html` parts below are used as they are: escape anything a person typed first. */
export const paragraphHtml = (html, style = '') => `<p style="${FONT}margin:0 0 16px;font-size:15px;line-height:23px;color:${INK};${style}">${html}</p>`;
export const noteHtml = (html) => paragraphHtml(html, `margin:20px 0 0;font-size:13px;line-height:20px;color:${MUTED_INK};`);
export const headingHtml = (html) => `<h2 style="${FONT}margin:28px 0 10px;font-size:18px;line-height:24px;font-weight:600;color:${INK};">${html}</h2>`;

/**
 * Outlook ignores padding on a link and margins on a table, so the space is on the cells there (mso-padding-alt).
 * Everywhere else it stays on the link, so the whole button can be clicked.
 */
export function buttonHtml(label, url) {
  return [
    '<table role="presentation" border="0" cellspacing="0" cellpadding="0" style="border-collapse:separate;">',
    '<tr><td height="18" style="height:18px;font-size:0;line-height:18px;">&nbsp;</td></tr><tr>',
    `<td align="center" valign="middle" bgcolor="${BRAND}" style="background:${BRAND};border-radius:6px;mso-padding-alt:13px 28px;">`,
    `<a href="${url}" target="_blank" style="${FONT}display:inline-block;padding:13px 28px;mso-padding-alt:0;border-radius:6px;font-size:15px;line-height:20px;font-weight:600;color:#FFFFFF;text-align:center;text-decoration:none;white-space:nowrap;"><span style="color:#FFFFFF;">${label}</span></a>`,
    '</td></tr></table>',
  ].join('');
}

/** The address under a button, for mail apps that block buttons. */
export const plainLinkHtml = (url) => `<p style="${FONT}margin:12px 0 0;font-size:13px;line-height:19px;color:${MUTED_INK};word-break:break-all;">If the button does not work, copy this link:<br>${url}</p>`;

/** Label and value rows, `[label, valueHtml]`. */
export function detailsHtml(rows) {
  const cell = `${FONT}padding:10px 12px 10px 0;border-bottom:1px solid ${RULE};font-size:15px;line-height:22px;`;
  return [
    `<table width="100%" cellspacing="0" cellpadding="0" style="margin-top:20px;border-top:2px solid ${INK};">`,
    ...rows.map(([label, value]) => `<tr><td width="34%" valign="top" style="${cell}color:${MUTED_INK};">${label}</td><td valign="top" style="${cell}color:${INK};font-weight:600;word-break:break-word;">${value}</td></tr>`),
    '</table>',
  ].join('');
}

const HELP = `Sent automatically by TYLO ONE. For help, write to <a href="mailto:updates@tylocare.com" style="color:${BRAND};">updates@tylocare.com</a>.`;

/**
 * A whole email. `cid:tylo-logo` is attached when it is sent (emailImages.js).
 * Give every email a title, a line under it and the part of TYLO ONE it comes from; `attention` colours the line for problems.
 */
export function emailHtml({ title, line = '', body, moduleName = 'TYLO ONE', attention = false, footer = HELP }) {
  return [
    '<!doctype html>',
    '<html lang="en"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" /><meta name="color-scheme" content="light" />',
    '<style>@media only screen and (max-width:620px){',
    '.pad{padding-left:18px !important;padding-right:18px !important}.camps thead{display:none !important}.lbl{display:inline !important}',
    '.figs,.figs>tbody,.figs>tbody>tr{display:block !important}.fig{display:inline-block !important;width:49% !important;box-sizing:border-box;padding:0 8px 12px 0 !important;border:0 !important;vertical-align:top}',
    `.camps,.camps tbody,.camp,.camp td{display:block !important}.camps{border-top:2px solid ${INK}}.camp{padding:10px 0;border-bottom:1px solid ${RULE}}.camp td{padding:2px 0 !important;border:0 !important}`,
    '} </style></head>',
    '<body style="margin:0;padding:0;background:#EEF1F4;">',
    '<table role="presentation" width="100%" cellspacing="0" cellpadding="0" bgcolor="#EEF1F4" style="background:#EEF1F4;"><tr><td align="center" style="padding:24px 8px;">',
    `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" bgcolor="#FFFFFF" style="max-width:680px;background:#FFFFFF;border:1px solid ${RULE};border-top:4px solid ${BRAND};">`,
    `<tr><td class="pad" style="padding:20px 32px;border-bottom:1px solid ${RULE};"><table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr>`,
    `<td style="${FONT}color:${INK};font-weight:600;"><img src="cid:tylo-logo" width="112" height="42" alt="Tylo Care" style="display:block;border:0;"></td>`,
    `<td align="right" style="${FONT}font-size:13px;line-height:19px;color:${MUTED_INK};">${moduleName}</td>`,
    '</tr></table></td></tr>',
    '<tr><td class="pad" style="padding:28px 32px 0;">',
    `<h1 class="title" style="${FONT}margin:0;font-size:24px;line-height:32px;font-weight:600;color:${INK};">${title}</h1>`,
    line ? `<p style="${FONT}margin:4px 0 0;font-size:15px;line-height:22px;color:${attention ? `${ATTENTION_TEXT};font-weight:600` : MUTED_INK};">${line}</p>` : '',
    '</td></tr>',
    `<tr><td class="pad" style="${FONT}padding:22px 32px 34px;font-size:15px;line-height:23px;color:${INK};">${body}</td></tr>`,
    `<tr><td class="pad" bgcolor="#F6F8FA" style="${FONT}background:#F6F8FA;padding:16px 32px;border-top:1px solid ${RULE};font-size:13px;line-height:19px;color:${MUTED_INK};">${footer}</td></tr>`,
    '</table></td></tr></table></body></html>',
  ].join('');
}

/** Plain text as paragraphs, made safe. */
export const textHtml = (text) => String(text || '').trim().split(/(?:\r?\n){2,}/)
  .map((part) => paragraphHtml(escapeHtml(part).replace(/\r?\n/g, '<br>'))).join('');

/**
 * Every sender passes its email through here, so none can leave without the letterhead.
 * An email already built with emailHtml() is returned as it is; bare HTML or plain text becomes its body.
 */
export function withLetterhead({ html = '', text = '', subject = '', title = subject, line = '', moduleName }) {
  const own = String(html || '');
  if (own.includes('cid:tylo-logo')) return own;
  const inner = own.match(/<body[^>]*>([\s\S]*?)<\/body>/i)?.[1] ?? own;
  return emailHtml({ title: escapeHtml(title || 'Message from TYLO ONE'), line: escapeHtml(line), moduleName, body: inner.trim() || textHtml(text) });
}
