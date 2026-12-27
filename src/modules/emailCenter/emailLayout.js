/**
 * The look every TYLO ONE email shares: Tylo Care logo, navy band with the title, thin-ruled tables, teal button.
 * Everything is inline because many mail apps drop <style>; the <style> only rearranges the email on phones.
 */

/** Set on every cell: many mail apps drop styles from the page and body. */
export const FONT = "font-family:'Segoe UI',Arial,sans-serif;";
export const INK = '#0B2239';
export const MUTED_INK = '#51647A';
export const RULE = '#D5DDE5';
/** Amber always means "needs attention" and teal "on track"; nothing else uses them, except the teal button and links. */
export const ATTENTION = '#D9730D';
export const ON_TRACK = '#147370';
const LINK = '#0B625C';

const ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ENTITIES[c]);

/** `html` parts below are used as they are: escape anything a person typed first. */
export const paragraphHtml = (html, style = '') => `<p style="${FONT}margin:0 0 16px;font-size:15px;line-height:23px;color:${INK};${style}">${html}</p>`;
export const noteHtml = (html) => paragraphHtml(html, `margin:20px 0 0;font-size:13px;line-height:20px;color:${MUTED_INK};`);
export const headingHtml = (html) => `<h2 style="${FONT}margin:28px 0 10px;font-size:18px;line-height:24px;font-weight:600;color:${INK};">${html}</h2>`;

export function buttonHtml(label, url) {
  return [
    '<table role="presentation" cellspacing="0" cellpadding="0" style="margin-top:26px;"><tr>',
    `<td bgcolor="${LINK}" style="background:${LINK};border-radius:4px;">`,
    `<a href="${url}" style="${FONT}display:inline-block;padding:12px 22px;font-size:15px;font-weight:600;color:#FFFFFF;text-decoration:none;">${label}</a>`,
    '</td></tr></table>',
  ].join('');
}

/** The address under a button, for mail apps that block buttons. */
export const plainLinkHtml = (url) => `<p style="${FONT}margin:12px 0 0;font-size:13px;line-height:19px;color:${MUTED_INK};word-break:break-all;">If the button does not work, copy this link:<br>${url}</p>`;

/** Label and value rows, `[label, valueHtml]`. */
export function detailsHtml(rows) {
  const cell = `${FONT}padding:10px 12px 10px 0;border-bottom:1px solid ${RULE};font-size:14px;line-height:20px;`;
  return [
    `<table width="100%" cellspacing="0" cellpadding="0" style="margin-top:20px;border-top:2px solid ${INK};">`,
    ...rows.map(([label, value]) => `<tr><td width="34%" valign="top" style="${cell}color:${MUTED_INK};">${label}</td><td valign="top" style="${cell}color:${INK};font-weight:600;word-break:break-word;">${value}</td></tr>`),
    '</table>',
  ].join('');
}

const HELP = `Sent automatically by TYLO ONE. For help, write to <a href="mailto:updates@tylocare.com" style="color:${LINK};">updates@tylocare.com</a>.`;

/**
 * A whole email. `cid:tylo-logo` is attached when it is sent (emailImages.js).
 * `wide` is for reports with tables of four columns; `attention` adds the amber line for problems.
 */
export function emailHtml({ title, line = '', intro = '', body, moduleName = '', wide = false, attention = false, footer = HELP }) {
  return [
    '<!doctype html>',
    '<html lang="en"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" /><meta name="color-scheme" content="light" />',
    '<style>@media only screen and (max-width:620px){',
    '.pad{padding-left:18px !important;padding-right:18px !important}.title{font-size:24px !important;line-height:30px !important}.camps thead{display:none !important}.lbl{display:inline !important}',
    '.figs,.figs>tbody,.figs>tbody>tr{display:block !important}.fig{display:inline-block !important;width:49% !important;box-sizing:border-box;padding:0 8px 12px 0 !important;border:0 !important;vertical-align:top}',
    `.camps,.camps tbody,.camp,.camp td{display:block !important}.camps{border-top:2px solid ${INK}}.camp{padding:10px 0;border-bottom:1px solid ${RULE}}.camp td{padding:2px 0 !important;border:0 !important}`,
    '} </style></head>',
    '<body style="margin:0;padding:0;background:#EEF1F4;">',
    '<table role="presentation" width="100%" cellspacing="0" cellpadding="0" bgcolor="#EEF1F4" style="background:#EEF1F4;"><tr><td align="center" style="padding:20px 8px;">',
    `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" bgcolor="#FFFFFF" style="max-width:${wide ? 760 : 640}px;background:#FFFFFF;">`,
    '<tr><td class="pad" style="padding:18px 32px;"><table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr>',
    `<td style="${FONT}color:${INK};font-weight:600;"><img src="cid:tylo-logo" width="112" height="42" alt="Tylo Care" style="display:block;border:0;"></td>`,
    `<td align="right" style="${FONT}font-size:14px;line-height:20px;color:${MUTED_INK};">${moduleName}</td>`,
    '</tr></table></td></tr>',
    `<tr><td class="pad" bgcolor="#0B2A47" style="${FONT}background:#0B2A47;padding:28px 32px 30px;color:#FFFFFF;${attention ? `border-bottom:5px solid ${ATTENTION};` : ''}">`,
    `<h1 class="title" style="${FONT}margin:0;font-size:${wide ? '30px;line-height:38px' : '26px;line-height:34px'};font-weight:600;color:#FFFFFF;">${title}</h1>`,
    line ? `<p style="${FONT}margin:6px 0 0;font-size:15px;line-height:22px;color:#D3E0EA;">${line}</p>` : '',
    '</td></tr>',
    `<tr><td class="pad" style="${FONT}padding:28px 32px 34px;font-size:15px;line-height:23px;color:${INK};">${intro ? `<p style="${FONT}margin:0;font-size:15px;line-height:23px;color:${INK};">${intro}</p>` : ''}${body}</td></tr>`,
    `<tr><td class="pad" style="${FONT}padding:16px 32px 20px;border-top:1px solid ${RULE};font-size:12px;line-height:18px;color:${MUTED_INK};">${footer}</td></tr>`,
    '</table></td></tr></table></body></html>',
  ].join('');
}
