/**
 * What came of each birthday card, and when to stop sending them. The result is kept on the message;
 * a pause takes the greetings tick off the person's record, with the reason, so the team sees it.
 */
import { istTodayIso } from '../campOps/istTime.js';
import { Contact } from '../contacts/contact.model.js';
import { withProviderLock } from '../contacts/contactWorkers.js';
import { User } from '../users/user.model.js';
import { MESSAGE_STATUS, WA_ERROR, whatsapp } from '../whatsapp/index.js';
import { normalizePhone } from '../whatsapp/phone.js';

export const SOURCE_MODULE = 'birthday';
export const GREETING_BUTTONS = Object.freeze({ thanks: 'Thank You Tylo', stop: 'Stop Greetings' });
export const greetingKey = (phoneE164, year) => `${phoneE164}|${year}`;

const DAY = 24 * 60 * 60_000;
/** Meta keeps trying a switched-off phone for up to 30 days; people get as long to answer. */
const SETTLE_AFTER = 30 * DAY;
const REPLY_WITHIN = 2 * DAY;
/** Meta's code for a number it cannot deliver to, usually because it is not on WhatsApp. */
const UNREACHABLE_CODE = '131026';
const STOPPED_CODES = new Set(['131050', WA_ERROR.OPTED_OUT, WA_ERROR.CONSENT_REQUIRED, WA_ERROR.ERASED]);

const greeting = (phoneE164, year) => whatsapp.findSystemMessage({ sourceModule: SOURCE_MODULE, idempotencyKey: greetingKey(phoneE164, year) });

/** Takes the tick off every record with this number and notes why. */
export async function pauseGreetings(phoneE164, reason) {
  const paused = { whatsappGreetings: false, greetingsPaused: reason };
  const hasNumber = (person, phone) => person.whatsappGreetings === true && normalizePhone(phone) === phoneE164;
  const [contacts, users] = await Promise.all([
    Contact.find({ isDeleted: false, $or: [{ whatsappGreetings: true }, { resourceType: 'Service Provider' }] }),
    User.find({ isDeleted: false, whatsappGreetings: true }),
  ]);
  for (const contact of contacts) {
    const inRoster = (row) => (row.providerEmployees || []).some((emp) => hasNumber(emp, emp.mobile || emp.contact));
    if (hasNumber(contact, contact.contact || contact.mobile)) {
      Object.assign(contact, paused);
      await contact.save();
    }
    if (!inRoster(contact)) continue;
    await withProviderLock(contact._id, async () => {
      const provider = await Contact.findOne({ _id: contact._id, isDeleted: false });
      if (!provider || !inRoster(provider)) return;
      provider.providerEmployees = provider.providerEmployees.map((emp) => (hasNumber(emp, emp.mobile || emp.contact) ? { ...emp, ...paused } : emp));
      await provider.save();
    });
  }
  for (const user of users) {
    if (!hasNumber(user, user.phone)) continue;
    Object.assign(user, paused);
    await user.save();
  }
}

/** An answer on WhatsApp. True when it was one of the card's buttons, so nobody else needs to answer. */
export async function answerBirthdayReply({ type, text, contextWamid, wamid, phoneE164, waContactId }) {
  const pressed = type === 'button' ? String(text || '').trim() : '';
  const quoted = await whatsapp.findByWamid(contextWamid);
  let card = quoted?.sourceModule === SOURCE_MODULE ? quoted : null;
  if (!card && !contextWamid && phoneE164) {
    // Someone who simply writes back soon after the card has answered it too.
    const year = Number(istTodayIso().slice(0, 4));
    const latest = await greeting(phoneE164, year) || await greeting(phoneE164, year - 1);
    if (latest && Date.now() - Date.parse(latest.createdAt) < REPLY_WITHIN) card = latest;
  }
  if (!card) return false;
  if (pressed !== GREETING_BUTTONS.stop) {
    if (card.outcome !== 'stopped') await whatsapp.settleMessage(card._id, 'thanked');
    return pressed === GREETING_BUTTONS.thanks;
  }
  await whatsapp.stopGreetings({ waContactId, reason: `Tapped ${GREETING_BUTTONS.stop} on the birthday card` });
  await whatsapp.settleMessage(card._id, 'stopped');
  if (phoneE164) await pauseGreetings(phoneE164, 'stopped');
  await whatsapp.sendMessage({
    actor: { type: 'system' },
    idempotencyKey: `stop:${wamid}`,
    to: { waContactId },
    type: 'text',
    purpose: 'service',
    text: 'Done. You will not get birthday cards from Tylo Care any more. Other messages, such as camp updates, are not affected.',
    sourceModule: `${SOURCE_MODULE}_reply`,
    sourceRef: card._id,
  }).catch((err) => console.warn('[birthday] stop not confirmed:', err?.code || err?.message));
  return true;
}

/** What came of a card nobody answered, or '' while it is too early to say. */
function resultOf(message, now) {
  const code = String(message.blockedCode || message.lastError?.code || '');
  const old = now.getTime() - Date.parse(message.createdAt) > SETTLE_AFTER;
  switch (message.status) {
    case MESSAGE_STATUS.FAILED:
    case MESSAGE_STATUS.BLOCKED:
      if (STOPPED_CODES.has(code)) return 'stopped';
      return code === UNREACHABLE_CODE ? 'unreachable' : 'held';
    case MESSAGE_STATUS.DELIVERED:
    case MESSAGE_STATUS.READ:
      return old ? 'unanswered' : '';
    case MESSAGE_STATUS.ACCEPTED:
    case MESSAGE_STATUS.SENT:
      return old ? 'unreachable' : '';
    default:
      return old ? 'held' : '';
  }
}

/** True when the card before this one also went unanswered. Years Meta held back are passed over. */
async function unansweredBefore(phoneE164, year) {
  for (let y = year - 1; y >= year - 3; y -= 1) {
    const outcome = (await greeting(phoneE164, y))?.outcome;
    if (outcome !== 'held') return outcome === 'unanswered';
  }
  return false;
}

/** Once a day: notes what came of earlier cards and pauses greetings where that is due. */
export async function reviewGreetings(now = new Date()) {
  for (const message of await whatsapp.listUnsettledMessages(SOURCE_MODULE)) {
    try {
      let outcome = resultOf(message, now);
      if (!outcome) continue;
      const [phoneE164, year] = message.idempotencyKey.split('|');
      if (outcome === 'unanswered' && await unansweredBefore(phoneE164, Number(year))) outcome = 'no_reply';
      if (['stopped', 'unreachable', 'no_reply'].includes(outcome)) await pauseGreetings(phoneE164, outcome);
      await whatsapp.settleMessage(message._id, outcome);
    } catch (err) {
      console.error('[birthday] one result not noted:', err?.message || err);
    }
  }
}
