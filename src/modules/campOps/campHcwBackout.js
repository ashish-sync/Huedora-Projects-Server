/**
 * An HCW who says they cannot attend a camp, by button or in their own words. It is noted on the camp as
 * `hcwBackout`; the HCW stays assigned until the coordinator replaces them, confirms they are still
 * coming, or cancels the camp.
 */
import { setFieldsByIds } from '../../store/persistence.js';
import { firstPhone, oneLine } from './campMessageLayout.js';

const CAMPS = 'camp_ops_camps';
const WORDS_MAX = 200;

const openAssignment = (camp) => (Array.isArray(camp.hcwAssignmentHistory) ? camp.hcwAssignmentHistory : []).find((entry) => !entry.endedAt);

/** True until the coordinator settles it. Assigning someone else, or the same HCW again, settles it. */
export function isBackoutOpen(camp) {
  const backout = camp?.hcwBackout;
  if (!backout?.at || backout.settledAt || ['cancelled', 'rejected'].includes(camp.status)) return false;
  return backout.phone === firstPhone(camp.hcwContact) && backout.at >= (openAssignment(camp)?.assignedAt || '');
}

/** What the coordinator reads. The HCW's own words only when they typed them. */
export const backoutText = ({ words }) => (words ? `HCW cannot attend: "${words}"` : 'HCW cannot attend');

/** Notes it once; saying it again while it is open changes nothing. Returns the camp as it now is. */
export async function recordBackout(camp, { phone, words = '', now = new Date() }) {
  if (isBackoutOpen(camp)) return camp;
  const said = oneLine(words).replace(/"/g, "'");
  const hcwBackout = {
    phone, at: now.toISOString(), words: said.length > WORDS_MAX ? `${said.slice(0, WORDS_MAX - 1)}…` : said, settledAt: null, settledByEmail: '',
  };
  // Only this field, so a colleague saving the camp at the same moment loses nothing.
  const { failed } = await setFieldsByIds(CAMPS, [{ id: String(camp._id), set: { hcwBackout } }]);
  if (failed.length) throw new Error(`back-out not saved: ${failed[0].error}`);
  return { ...camp, hcwBackout };
}

/** The coordinator spoke to the HCW, and they are still coming. */
export async function settleBackout(camp, { actor = null, now = new Date() } = {}) {
  const hcwBackout = { ...camp.hcwBackout, settledAt: now.toISOString(), settledByEmail: actor?.email || '' };
  const { failed } = await setFieldsByIds(CAMPS, [{ id: String(camp._id), set: { hcwBackout } }]);
  if (failed.length) throw new Error(`back-out not settled: ${failed[0].error}`);
  return { ...camp, hcwBackout };
}

// ── "I can't come", in their own words ──────────────────────────────────────

/** About a form, a photo or a delay, not about coming to the camp. */
const OTHER_TOPIC = /\b(?:forms?|selfies?|photos?|pics?|upload\w*|otp|links?|app|login|network|on time|before|early|earlier|till|until|by \d)\b/;
/** Someone else is not coming. */
const OTHER_PERSON = /\b(?:doctor|dr|patients?|client|he|she|they|nobody|no ?one|contact person|staff)\b(?! (?:sir|ji))/;
const UNSURE = /^(?:if|what if|in case|agar|can i|could i|should i|may i|is it|kya)\b|\b(?:if i|agar main|agar mai)\b/;

const CANNOT = "(?:can ?not|cant|cnt|can t|couldnt|could not|unable to|not able to|wont|won t|will not|(?:wont|will not) be able to|not possible(?: for me)? to|(?:dont|do not) want to)";
const ENGLISH = [
  new RegExp(`\\b${CANNOT} (?:(?:be able to|to|really|also|even|be) ){0,2}(?:come|attend|make it|join|be there|available|present)\\b`),
  new RegExp(`\\b${CANNOT} (?:be able to )?(?:go|reach|travel|do|take|visit|cover|manage)(?: \\w+){0,3} (?:camps?|clinic|duty|there|today|tomorrow|assignment)\\b`),
  new RegExp(`\\b${CANNOT} (?:go|reach)$`),
  /\b(?:i am|im|i m|i will be|ill be|am|i)(?: (?:sorry|really|also)){0,2} (?:not|un) ?(?:coming|available|attending|going|free)\b/,
  /^(?:sorry |sir |madam |maam |mam |hi |hello )*not (?:coming|available|attending)\b/,
  /\b(?:send|assign|arrange|find|give)(?: \w+){0,2} (?:someone else|somebody else|another (?:hcw|person|nurse|technician|worker)|(?:a )?replacement)\b/,
  /\breplace me\b|\bback(?:ing)? out\b/,
];

const NO = '(?:nahi|nahin|nhi|nahee|nai|nhin)';
const FIRST_PERSON = '(?:aa?unga|aa?ungi|aa?oonga|aa?oongi|jaa?unga|jaa?ungi|paa?unga|paa?ungi|paa?oonga|payunga|payungi|sakunga|sakungi|sakta|sakti|sakte|karunga|karungi|pahu?n?chunga|pahu?n?chungi)';
const MOVING = /\b(?:aa|a|aana|ana|ja|jaa|jana|jaana|come|attend|camp|duty|pahu?n?ch\w*|aa?u?o?ng[ai]\w*|aa?ung[ai]|aa?oong[ai]|jaa?ung[ai])\b/;
const HINGLISH = [
  new RegExp(`\\b${NO} (?:(?:aa|a|ja|jaa|attend|camp|duty|come|kar|pahu?n?ch|ho) ){0,3}${FIRST_PERSON}\\b`),
  new RegExp(`\\b(?:main|mai|me|mein|mei|hum)\\b.*\\b${NO} (?:aa|a|ja|jaa|attend kar|camp kar) (?:raha|rahi|rha|rhi|rahe)\\b`),
  new RegExp(`\\b(?:aana|ana|jana|jaana|attend|mujhse|mujse)\\b.*(?:${NO} ho (?:pa+yega|pa+ega|sakta|sakega)|${NO} hoga|possible ${NO}|mumkin ${NO})`),
];
const HINDI = /(?:आ|जा|पहुंच|पहुँच|कैंप|कैम्प|ड्यूटी|अटेंड).*(?:नहीं|नही).*(?:पा(?:ऊ|उ)[ंँ]?ग[ाी]|सकत[ाीे]|सकूंग[ाी])|(?:नहीं|नही) (?:आ|जा|पहुंच|पहुँच|कर)[ \p{M}]*(?:पा(?:ऊ|उ)[ंँ]?ग[ाी]|सकत[ाीे]|(?:ऊ|उ)[ंँ]?ग[ाी]|सकूंग[ाी]|रह[ाी] हू)/u;

/**
 * Whether the text says the writer cannot come: English, Hindi, and Hindi in English letters. Careful on
 * purpose: anything it does not recognise reaches the coordinator as an ordinary message.
 */
export function saysCannotAttend(input) {
  const clauses = String(input ?? '').toLowerCase().replace(/[’‘'`]/g, '').split(/[.!?,;\n।]+/)
    .map((clause) => clause.replace(/[^\p{L}\p{M}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim()).filter(Boolean);
  return clauses.some((clause) => {
    if (UNSURE.test(clause) || OTHER_TOPIC.test(clause) || OTHER_PERSON.test(clause)) return false;
    if (HINDI.test(clause) || ENGLISH.some((pattern) => pattern.test(clause))) return true;
    return (MOVING.test(clause) || /\bmujh?se\b/.test(clause)) && HINGLISH.some((pattern) => pattern.test(clause));
  });
}
