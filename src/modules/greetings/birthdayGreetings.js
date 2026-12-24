/**
 * Birthday card on WhatsApp: contacts, people under a Service Provider and employees, on the day,
 * once a year. Only to people whose record says they agreed to greetings. Off unless
 * BIRTHDAY_WHATSAPP_ENABLED=true.
 *
 * Wording and picture to submit to Meta: docs/whatsapp-centre/07-birthday-greeting.md.
 */
import { env } from '../../config/env.js';
import { primaryClientOrigin } from '../../config/corsOrigins.js';
import { istMinutesOfDay, istTodayIso } from '../campOps/istTime.js';
import { Contact } from '../contacts/contact.model.js';
import { buildDirectoryRows } from '../contacts/contactWorkers.js';
import { User } from '../users/user.model.js';
import { whatsapp } from '../whatsapp/index.js';
import { normalizePhone } from '../whatsapp/phone.js';
import { makeBirthdayCard } from './birthdayCard.js';
import { answerBirthdayReply, GREETING_BUTTONS, greetingKey, reviewGreetings, SOURCE_MODULE } from './birthdayReplies.js';

export const BIRTHDAY_TEMPLATE = Object.freeze({
  name: 'birthday_greeting',
  language: 'en',
  paramCount: 1,
  hasImage: true,
  replyButtons: Object.values(GREETING_BUTTONS),
  body: 'Happy Birthday, {{1}}!\n\nThank you for being associated with Tylo Care. We wish you good health, happiness and a wonderful year ahead.\n\nWarm wishes from all of us at Tylo Care.',
});
const CARD_KIND = 'birthday';
whatsapp.registerCardMaker(CARD_KIND, makeBirthdayCard);
whatsapp.registerReplyHandler(answerBirthdayReply);
/** The card reading "Dear Friend", sent when a name can't be put on it. */
const CARD_PATH = '/brand/tylo-birthday-card.jpg';
const SWEEP_INTERVAL_MS = 15 * 60_000;
/** IST minutes of the day. Everyone is greeted at 8, before the working day; only if the server was down then, later that day. */
const HOURS = { from: 8 * 60, until: 19 * 60 };

const isLeapYear = (year) => new Date(Date.UTC(year, 1, 29)).getUTCMonth() === 1;

/** True on the birthday. Someone born on 29 February is greeted on the 28th in other years. */
export function isBirthday(dateOfBirth, todayIso) {
  const born = /^\d{4}-(\d{2}-\d{2})$/.exec(String(dateOfBirth || ''))?.[1];
  if (!born) return false;
  const [year, monthDay] = [Number(todayIso.slice(0, 4)), todayIso.slice(5)];
  return born === monthDay || (born === '02-29' && monthDay === '02-28' && !isLeapYear(year));
}

/** Everyone to greet today, once per number: an employee may also be in the Contact Directory. */
async function peopleToGreet(today) {
  const [contacts, users] = await Promise.all([
    Contact.find({ isDeleted: false }),
    User.find({ isDeleted: false, isActive: { $ne: false } }),
  ]);
  const everyone = [
    ...buildDirectoryRows(contacts).filter((row) => row.rowType !== 'provider').map((row) => ({ ...row, phone: row.contact || row.mobile })),
    ...users.map((u) => ({ _id: u._id, name: u.fullName, phone: u.phone, dateOfBirth: u.dateOfBirth, whatsappGreetings: u.whatsappGreetings })),
  ];
  const byPhone = new Map();
  for (const person of everyone) {
    const name = String(person.name || '').replace(/\s+/g, ' ').trim();
    if (!name || person.whatsappGreetings !== true || !isBirthday(person.dateOfBirth, today)) continue;
    const phoneE164 = normalizePhone(person.phone);
    if (phoneE164 && !byPhone.has(phoneE164)) byPhone.set(phoneE164, { id: String(person._id), name, phoneE164 });
  }
  return [...byPhone.values()];
}

let running = false;

export async function runBirthdayGreetings({ now = new Date(), enabled = env.birthdayWhatsAppEnabled } = {}) {
  const result = { queued: 0, blocked: 0, failed: 0 };
  const minutes = istMinutesOfDay(now);
  if (!enabled || running || minutes < HOURS.from || minutes >= HOURS.until) return { ...result, skipped: true };
  running = true;
  try {
    const today = istTodayIso(now);
    // First, so nobody whose greetings should pause is greeted today.
    await reviewGreetings(now);
    const people = await peopleToGreet(today);
    if (!people.length) return result;
    if (!(await whatsapp.isTemplateReady({ ...BIRTHDAY_TEMPLATE, allowMarketing: true }))) return { ...result, notReady: true };
    for (const { id, name, phoneE164 } of people) {
      try {
        const idempotencyKey = greetingKey(phoneE164, today.slice(0, 4));
        if (await whatsapp.findSystemMessage({ sourceModule: SOURCE_MODULE, idempotencyKey })) continue;
        await whatsapp.noteGreetingConsent({ phoneE164, name, evidence: 'Greetings tick on their record in TYLO ONE' });
        const { blocked } = await whatsapp.sendMessage({
          actor: { type: 'system' },
          idempotencyKey,
          to: { phone: phoneE164 },
          type: 'template',
          purpose: 'marketing',
          template: {
            name: BIRTHDAY_TEMPLATE.name,
            language: BIRTHDAY_TEMPLATE.language,
            params: [name],
            headerImage: `${primaryClientOrigin()}${CARD_PATH}`,
            card: CARD_KIND,
          },
          allowExternal: true,
          sourceModule: SOURCE_MODULE,
          sourceRef: id,
        });
        result[blocked ? 'blocked' : 'queued'] += 1;
      } catch (err) {
        result.failed += 1;
        console.error('[birthday] one greeting failed:', err?.message || err);
      }
    }
    return result;
  } finally {
    running = false;
  }
}

export function startBirthdayGreetings() {
  if (!env.birthdayWhatsAppEnabled) return false;
  let doneOn = '';
  // One pass a day is enough: after it, this does no work until tomorrow.
  const run = () => doneOn !== istTodayIso() && runBirthdayGreetings()
    .then((r) => {
      if (!r.skipped && !r.notReady && !r.failed) doneOn = istTodayIso();
      if (r.notReady) console.warn('[birthday] waiting: WhatsApp is off, or birthday_greeting is not approved');
      if (r.queued || r.blocked || r.failed) console.log(`[birthday] queued=${r.queued} blocked=${r.blocked} failed=${r.failed}`);
    })
    .catch((err) => console.error('[birthday] sweep failed:', err?.message || err));
  setTimeout(run, 120_000).unref?.();
  setInterval(run, SWEEP_INTERVAL_MS).unref?.();
  console.log('[birthday] birthday greetings on WhatsApp are on');
  return true;
}
