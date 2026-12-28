/**
 * Camp files on WhatsApp: works out which file someone asked Zen for, and which ones a camp has.
 */
import { executionDocumentDisplayName } from '../campOps/executionDocumentName.js';
import { normalizeExecutionDocType } from '../campOps/campOps.lifecycle.js';
import { durableUploadRelativePath } from '../files/file.routes.js';

/** In the order they are offered and sent. */
export const FILE_KINDS = Object.freeze({
  in: { label: 'In Selfie', docType: 'gps_selfie', url: 'inTimeSelfieUrl' },
  out: { label: 'Out Selfie', docType: 'gps_selfie_out', url: 'outTimeSelfieUrl' },
  df: { label: 'Doctor Form (DF)', docType: 'doctor_form' },
  pf: { label: 'Patient Form (PF)', docType: 'patient_form' },
});
const ALL = Object.keys(FILE_KINDS);

/** Only files kept in the camp folder, whatever a record says. */
function campFileKey(url) {
  const key = durableUploadRelativePath(url).replace(/\\/g, '/');
  return key.startsWith('camp-ops/') && !key.split('/').includes('..') ? key : '';
}

/** Files of this camp, one entry each: { kind, label, key, name }. A selfie is the latest one only. */
export function campFiles(camp, kinds = ALL) {
  const docs = (camp.executionDocuments || [])
    .map((doc) => ({ type: normalizeExecutionDocType(doc?.docType), key: campFileKey(doc?.url), name: executionDocumentDisplayName(doc), at: String(doc?.uploadedAt || '') }))
    .filter((doc) => doc.key)
    .sort((a, b) => a.at.localeCompare(b.at));
  return ALL.filter((kind) => kinds.includes(kind)).flatMap((kind) => {
    const { label, docType, url } = FILE_KINDS[kind];
    const mine = docs.filter((doc) => doc.type === docType);
    if (!url) return mine.map(({ key, name }, i) => ({ kind, key, name, label: mine.length > 1 ? `${label} ${i + 1} of ${mine.length}` : label }));
    const key = campFileKey(camp[url]) || mine.at(-1)?.key;
    return key ? [{ kind, label, key, name: mine.find((doc) => doc.key === key)?.name || key.split('/').pop() }] : [];
  });
}

const SELFIE = /\b(?:gps\s+)?(?:selfies?|photos?|pics?|pictures?|images?|tasveer|tasvir)\b|सेल्फी|फोटो/;
const SELFIE_ALL = new RegExp(SELFIE.source, 'g');
const DOCTOR_FORM = /\bdf\b|\bdoctors?\s+(?:consent\s+)?forms?\b/g;
const PATIENT_FORM = /\bpf\b|\bpatients?\s+(?:consent\s+)?forms?\b/g;
const FORMS = /\bforms?\b/g;
const FILES = /\b(?:files?|documents?|docs)\b/g;
const SEND = /\b(?:send|share|show|give|get|fetch|download|forward|need|want|bhejo|bhej|bhejiye|bhejna|dikhao|dikha|dedo|de do|chahiye)\b|भेजो|दिखाओ|चाहिए/g;
/** "Has it come?" is answered in words. */
const QUESTION = /\b(?:aaya|aayi|aaye|aya|ayi|received|arrived|come|came|uploaded|status|kya|kab|when|has|have|is|hai|kaun|who|why|kyu|kyun)\b/;

const MORE_THAN_SELFIE = /\b(?:hcw|worker|nurse|technician|status|reach(?:ed)?|who|kaun|name|naam|cancelled|patients?)\b/;
/** Asks only whether the selfie has come ("selfie aaya kya", "is the selfie received"). */
export const asksIfSelfieCame = (input) => SELFIE.test(input) && QUESTION.test(input) && !MORE_THAN_SELFIE.test(input);

/**
 * What someone typed, read as a request for files.
 * @param {string} input lower case, without punctuation
 * @returns {{ kinds: string[], menu: boolean, rest: string } | null} null = not about a file.
 *   menu: let them choose. rest: the text without the file words, to find the camp from.
 */
export function askedFiles(input) {
  const asks = Boolean(input.match(SEND));
  let rest = input;
  const take = (pattern) => {
    const found = new RegExp(pattern.source).test(rest);
    rest = rest.replace(pattern, ' ');
    return found;
  };
  const kinds = new Set();
  if (take(DOCTOR_FORM)) kinds.add('df');
  if (take(PATIENT_FORM)) kinds.add('pf');
  if (SELFIE.test(rest)) {
    const [into, out] = [/\bin\b/.test(rest), /\bout\b/.test(rest)];
    // "Has the selfie come?" is answered by the camp details, which show the In Selfie.
    if (!asks && !out && !kinds.size && QUESTION.test(rest)) return null;
    rest = rest.replace(SELFIE_ALL, ' ');
    if (into || !out) kinds.add('in');
    if (out || !into) kinds.add('out');
  }
  if (take(FORMS) && !kinds.size) kinds.add('df').add('pf');
  const files = take(FILES);
  if (!kinds.size && !files) return null;
  rest = rest.replace(SEND, ' ').replace(/\b(?:in|out|time|both|dono|all|sab|saare|and|aur|the|of|for|ka|ki|ke|please|plz|pls|me|mujhe|can|you|camp|gps)\b/g, ' ').replace(/\s+/g, ' ').trim();
  if (!kinds.size && /\b(?:all|sab|saare)\b/.test(input)) ALL.forEach((kind) => kinds.add(kind));
  return { kinds: ALL.filter((kind) => kinds.has(kind)), menu: !kinds.size || (!asks && QUESTION.test(rest)), rest };
}
