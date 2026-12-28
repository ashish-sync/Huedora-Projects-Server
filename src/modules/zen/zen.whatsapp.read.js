/**
 * Works out what a typed WhatsApp message is asking when the free word rules cannot. Kept as small as
 * possible: a short instruction, one short message, and a few words back. The AI never writes a reply or
 * sees a camp, and what it returns can only narrow down the camps the person may already see.
 *
 * Off unless ZEN_WHATSAPP_AI_ENABLED=true and Zen's AI is set up. When it is off, slow, busy or unsure
 * the result is null and the keyword rules answer as before.
 * Names of doctors, HCWs and clients leave as stand-ins; phone numbers are removed.
 */
import { z } from 'zod';
import { env } from '../../config/env.js';
import { istTodayIso } from '../campOps/istTime.js';
import { buildNameIndex, createMasker, loadNameIndex } from './zen.mask.js';
import { isZenAiEnabled, requestZenJson } from './zen.service.js';
import { isHinglish } from './skills/askShared.js';

/** Both tries together. A person waiting on WhatsApp is better served by the menu than by silence. */
const READ_TIMEOUT_MS = 8000;
const MAX_CHARS = 200;
const DAY_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
export const WANTS = ['camps', 'files', 'summary', 'coordinator', 'unclear'];

const str = z.string().trim().max(120).nullish().catch('').transform((v) => v || '');
const day = str.transform((v) => (DAY_RE.test(v) ? v : ''));
const readSchema = z.object({
  wants: z.enum(WANTS),
  doctor: str,
  city: str,
  startDate: day,
  endDate: day,
});

const s = { type: 'STRING' };
const FIELDS = ['wants', 'doctor', 'city', 'startDate', 'endDate'];
const RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    wants: { type: 'STRING', enum: WANTS },
    doctor: s, city: s, startDate: s, endDate: s,
  },
  propertyOrdering: FIELDS,
  required: ['wants'],
};

export function readerSystem(now) {
  const today = istTodayIso(now);
  const weekday = new Date(`${today}T00:00:00Z`).toLocaleDateString('en-IN', { weekday: 'long', timeZone: 'UTC' });
  return [
    `Sort a WhatsApp message to an Indian healthcare camp company (English, Hindi or Hinglish). Today: ${today}, ${weekday}.`,
    'wants: camps (when, where, status, who is coming); files (send a photo or form); summary (monthly totals); coordinator (a request to change something, like a new time, a problem, complaint, or news like doctor away); unclear.',
    'Only if stated: doctor (as written), city (in English), startDate and endDate (YYYY-MM-DD). "kal"/"parso" can be past or future: use the verb.',
  ].join('\n');
}

/** "dr verma": a name even when it is in none of our lists. "dr kab aayenge" is not. */
const doctorsNamed = (text) =>
  [...text.matchAll(/\b(?:dr|doctor)\b\.?\s+(\p{L}[\p{L}\p{M}]{2,})/giu)]
    .map((m) => m[1])
    .filter((w) => !isHinglish(w) && !/^(?:sahab|saab|sir|madam|camp|clinic|form|name|address|visit|not|has|have|will|and|for|who|are|was|when|where|said|says|wants?|the|ke|ka|ki|ko|se|ne)$/i.test(w));

export const isReaderOn = () => env.zenWhatsAppAiEnabled === true && isZenAiEnabled();

/**
 * @param {{ input: string, camps?: object[], now?: Date }} options  camps: the person's own, used only to hide names
 * @returns {Promise<{ wants, doctor, city, startDate, endDate } | null>}
 */
export async function readMessage({ input, camps = [], now = new Date(), fetchImpl }) {
  if (!isReaderOn()) return null;
  try {
    const own = buildNameIndex({
      clients: camps.map((c) => c.clientName).filter(Boolean),
      people: camps.flatMap((c) => [c.doctorName, c.hcwName]).filter(Boolean),
      places: camps.map((c) => c.city).filter(Boolean),
    });
    const masker = createMasker(new Map([...(await loadNameIndex()), ...own]));
    const text = String(input).slice(0, MAX_CHARS);
    const { data } = await requestZenJson({
      system: readerSystem(now),
      prompt: masker.mask(text, doctorsNamed(text)),
      schema: RESPONSE_SCHEMA,
      signal: AbortSignal.timeout(READ_TIMEOUT_MS),
      ...(fetchImpl ? { fetchImpl } : {}),
    });
    const read = readSchema.parse(data);
    if (read.wants === 'unclear') return null;
    const [from, to] = [read.startDate || read.endDate, read.endDate || read.startDate].sort();
    return { ...read, startDate: from, endDate: to, doctor: masker.unmask(read.doctor), city: masker.unmask(read.city) };
  } catch (err) {
    // Never the message itself
    console.warn(`[zen-whatsapp] message not read by AI: ${err?.code || err?.name || 'error'}`);
    return null;
  }
}
