/**
 * Sorts a typed WhatsApp message into one of five kinds when the free word rules cannot. It costs as
 * little as possible: a two-line instruction, one short message, one word back, one try, and limits per
 * person and per day. The AI never writes a reply, sees a camp or picks one (zen.whatsapp.js does that).
 *
 * Off unless ZEN_WHATSAPP_AI_ENABLED=true and Zen's AI is set up. When it is off, over the limit, slow,
 * busy or unsure the result is null and the menu is shown as before.
 * Names of doctors, HCWs and clients leave as stand-ins; phone numbers are removed.
 */
import { z } from 'zod';
import { env } from '../../config/env.js';
import { buildNameIndex, createMasker, loadNameIndex } from './zen.mask.js';
import { isZenAiEnabled, requestZenJson } from './zen.service.js';
import { isHinglish } from './skills/askShared.js';

const READ_TIMEOUT_MS = 5000;
const MAX_CHARS = 160;
/** The answer is about 12 tokens; much tighter than this and the model stops before finishing it. */
const MAX_REPLY_TOKENS = 60;
const HOUR = 3_600_000;
export const MAX_READS_PER_PERSON = 5;
const MAX_REMEMBERED = 300;
export const WANTS = ['camps', 'files', 'summary', 'coordinator', 'unclear'];

const readSchema = z.object({ wants: z.enum(WANTS) });
const RESPONSE_SCHEMA = { type: 'OBJECT', properties: { wants: { type: 'STRING', enum: WANTS } }, required: ['wants'] };

export const READER_SYSTEM = [
  'Sort a WhatsApp message (English/Hindi/Hinglish) sent to a medical camp company.',
  'camps: when, where, who comes, did it happen or go well. files: send photo/form. summary: monthly totals. coordinator: change, problem, complaint, doctor away. Else unclear.',
].join('\n');

/** "dr verma": a name even when it is in none of our lists. "dr kab aayenge" is not. */
const doctorsNamed = (text) =>
  [...text.matchAll(/\b(?:dr|doctor)\b\.?\s+(\p{L}[\p{L}\p{M}]{2,})/giu)]
    .map((m) => m[1])
    .filter((w) => !isHinglish(w) && !/^(?:sahab|saab|sir|madam|camp|clinic|form|name|address|visit|not|has|have|will|and|for|who|are|was|when|where|said|says|wants?|the|ke|ka|ki|ko|se|ne)$/i.test(w));

export const isReaderOn = () => env.zenWhatsAppAiEnabled === true && isZenAiEnabled();

// Kept in memory: a restart only resets the counts.
let remembered = new Map(); // message with names hidden -> kind
let used = []; // { who, at }
export function clearReader() {
  remembered = new Map();
  used = [];
}
/** Counts one use, or says no when this person or the whole day has had enough. */
function mayRead(who, now) {
  const at = now.getTime();
  used = used.filter((u) => at - u.at < 24 * HOUR);
  if (used.length >= env.zenWhatsAppAiDailyLimit) return false;
  if (used.filter((u) => u.who === who && at - u.at < HOUR).length >= MAX_READS_PER_PERSON) return false;
  used.push({ who, at });
  return true;
}

/**
 * @param {{ input: string, who: string, camps?: object[], now?: Date }} options
 *   who: whose limit this counts towards. camps: the person's own, used only to hide names
 * @returns {Promise<{ wants: string } | null>}
 */
export async function readMessage({ input, who = '', camps = [], now = new Date(), fetchImpl }) {
  // One word on its own says too little to be worth a request
  if (!isReaderOn() || String(input).trim().split(/\s+/).length < 2) return null;
  try {
    const own = buildNameIndex({
      clients: camps.map((c) => c.clientName).filter(Boolean),
      people: camps.flatMap((c) => [c.doctorName, c.hcwName]).filter(Boolean),
      places: camps.map((c) => c.city).filter(Boolean),
    });
    const masker = createMasker(new Map([...(await loadNameIndex()), ...own]));
    const text = String(input).replace(/\s+/g, ' ').trim().slice(0, MAX_CHARS);
    const prompt = masker.mask(text, doctorsNamed(text));
    const key = prompt.toLowerCase();
    let wants = remembered.get(key);
    if (!wants) {
      if (!mayRead(who, now)) return null;
      const { data } = await requestZenJson({
        system: READER_SYSTEM,
        prompt,
        schema: RESPONSE_SCHEMA,
        signal: AbortSignal.timeout(READ_TIMEOUT_MS),
        maxTokens: MAX_REPLY_TOKENS,
        oneTry: true,
        ...(fetchImpl ? { fetchImpl } : {}),
      });
      wants = readSchema.parse(data).wants;
      if (remembered.size >= MAX_REMEMBERED) remembered.delete(remembered.keys().next().value);
      remembered.set(key, wants);
    }
    return wants === 'unclear' ? null : { wants };
  } catch (err) {
    // Never the message itself
    console.warn(`[zen-whatsapp] message not read by AI: ${err?.code || err?.name || 'error'}`);
    return null;
  }
}
