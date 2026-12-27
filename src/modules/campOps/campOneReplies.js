/**
 * What happens when someone answers a Camp One message. Started with the messages (CAMP_ONE_MESSAGES_ENABLED).
 *
 * | Answer | From | What happens |
 * | --- | --- | --- |
 * | Cannot attend, or a text such as "I can't come" | HCW | noted on the camp, urgent coordinator alert, Zen replies |
 * | Running late | HCW | urgent coordinator alert, Zen replies |
 * | Ask coordinator / Need help | contact person / HCW | the coordinator is asked to reply in WhatsApp Centre, Zen replies |
 *
 * Nothing on the camp's assignment changes here; the coordinator decides. Any other message is left to Zen.
 */
import { env } from '../../config/env.js';
import { formatTime, formatWeekdayDate } from '../../utils/dateFormat.js';
import { toProperTitleCase } from '../../utils/textFormat.js';
import { whatsapp } from '../whatsapp/index.js';
import { CHOICE_LIMITS } from '../whatsapp/whatsapp.constants.js';
import { sendCoordinatorAlert } from './campCoordinatorAlerts.js';
import { backoutText, recordBackout, saysCannotAttend } from './campHcwBackout.js';
import { addDays, campDay, campStartMs, contactOf, doctorOf, firstPhone, oneLine } from './campMessageLayout.js';
import { SOURCE_MODULE } from './campOneMessages.js';
import { isMessagedCamp } from './campOnePilot.js';
import { CAMP_ONE_TEMPLATES } from './campOneTemplates.js';
import { resolveInTimeSelfieUrl } from './campOps.lifecycle.js';
import { CampOpsCamp } from './campOps.model.js';
import { alertTeam } from './campWhatsAppReplies.js';
import { istTodayIso } from './istTime.js';

const HOUR = 60 * 60_000;
/** An HCW who never came can still say so for this long after the start. */
const AFTER_START_MS = 2 * HOUR;
/** The same request tapped again within this time is not a new one. As long as Zen leaves a chat to the team. */
const ASKED_MS = 2 * HOUR;
const AHEAD_DAYS = 30;
const MAX_CHOICES = 9;
/** Zen's own "I can't attend" list uses the same ids, so both lists end up here. */
const ABSENT = 'zen:absent:';
const ABSENT_ALL = `${ABSENT}all:`;
const TO_HCW = new Set(['campAssigned', 'dayBefore', 'dayBeforeList', 'startSoon', 'formPending', 'hcwCancelled', 'hcwReleased']);

export const REPLIES = Object.freeze({
  cannotAttend: 'Thank you for letting me know. I have informed your coordinator, who will call you shortly.',
  runningLate: 'Thank you for letting me know. I have informed your coordinator. Please upload your In Selfie as soon as you reach the clinic.',
  whichCamp: 'Which camp can you not attend? Tap *Choose a camp*, and I\'ll inform your coordinator.',
  asked: 'I have told your coordinator. They will reply here during working hours. You can type your question now, and they will see it.',
  askedAlready: 'Your coordinator already has your request and will reply here during working hours.',
  cancelled: 'This camp has been cancelled, so please do not travel to the clinic.',
  released: 'You are no longer assigned to this camp, so please do not travel to the clinic.',
  started: 'Your In Selfie for this camp has already been received. Thank you.',
});

const plain = (row) => (row?.toObject ? row.toObject() : row);
const isClosed = (camp) => ['cancelled', 'rejected'].includes(camp.status);
const isHcwOf = (camp, phone) => firstPhone(camp.hcwContact) === phone;
const hasSelfie = (camp) => Boolean(oneLine(camp.inTime) || resolveInTimeSelfieUrl(camp));

/** The HCW can still say they are not coming, or are late. */
function isAhead(camp, now) {
  if (isClosed(camp) || camp.status === 'executed' || hasSelfie(camp)) return false;
  const start = campStartMs(camp);
  return start == null ? campDay(camp) >= istTodayIso(now) : now.getTime() <= start + AFTER_START_MS;
}

/** The camps this HCW still has to do, nearest first. */
async function campsAhead(phone, now) {
  // Numbers are typed by hand, so allow spaces and dashes between the digits.
  const $regex = phone.slice(-10).split('').join('[\\s-]*');
  const today = istTodayIso(now);
  const rows = await CampOpsCamp.find({
    isDeleted: false, status: 'approved', campDate: { $gte: addDays(today, -1), $lt: addDays(today, AHEAD_DAYS + 1) }, hcwContact: { $regex },
  }).limit(200).maxTime(8000);
  const key = (camp) => `${campDay(camp)} ${camp.startTime}`;
  return rows.map(plain).filter((camp) => isHcwOf(camp, phone) && isAhead(camp, now)).sort((a, b) => key(a).localeCompare(key(b)));
}

const clip = (value, max) => (value.length > max ? `${value.slice(0, max - 1).trimEnd()}…` : value);

function campChoices(camps) {
  const { ROW_TITLE, ROW_DETAIL } = CHOICE_LIMITS;
  const days = new Set(camps.map(campDay));
  const rows = camps.slice(0, MAX_CHOICES).map((camp) => ({
    id: `${ABSENT}${camp._id}`,
    title: clip(doctorOf(camp) ? `Dr. ${doctorOf(camp)}` : oneLine(camp.campId) || 'Camp', ROW_TITLE),
    description: clip([formatWeekdayDate(campDay(camp), { weekday: 'short' }), camp.startTimeMissing ? '' : formatTime(camp.startTime), oneLine(camp.city)].filter(Boolean).join(', '), ROW_DETAIL),
  }));
  if (days.size === 1) rows.push({ id: `${ABSENT_ALL}${[...days][0]}`, title: 'All of these camps', description: 'I cannot attend any of them' });
  return { list: { label: 'Choose a camp', sections: [{ title: 'Your camps', rows }] } };
}

/** Our message they answered: its kind, the camps it was about, and who it went to. */
async function answeredMessage(contextWamid) {
  const message = contextWamid ? await whatsapp.findByWamid(contextWamid) : null;
  if (message?.sourceModule !== SOURCE_MODULE) return null;
  const parts = String(message.idempotencyKey).split('|');
  if (!Object.hasOwn(CAMP_ONE_TEMPLATES, parts[0])) return null;
  return {
    kind: parts[0],
    isList: parts[0].endsWith('List'),
    camp: plain(await CampOpsCamp.findOne({ _id: message.sourceRef, isDeleted: false })),
    // The booking IDs of a combined message, "(CMP-1024)" at the end of each camp.
    campIds: parts[0].endsWith('List') ? String(message.template?.params?.at(-1) || '').split('; ').map((entry) => /\(([^()]+)\)$/.exec(entry)?.[1]).filter(Boolean) : [],
    phone: TO_HCW.has(parts[0]) ? parts.at(-1) : '',
  };
}

/**
 * Answers a Camp One button or an HCW's "I can't come". Returns true when nobody else needs to answer.
 * @param {{ type, text, choice?, contextWamid, wamid, phoneE164, waContactId, conversation, senderName?, sendingOn? }} reply
 */
export async function answerCampOneReply(reply, { now = new Date(), enabled = env.campOneMessagesEnabled } = {}) {
  const { type, text, choice = '', contextWamid, wamid, phoneE164, waContactId, conversation, senderName = '', sendingOn = false } = reply;
  if (!enabled || !['text', 'button', 'interactive'].includes(type)) return false;
  const chosen = type === 'interactive' && choice.startsWith(ABSENT);
  if (type === 'interactive' && !chosen) return false;
  const answered = chosen ? null : await answeredMessage(contextWamid);
  const button = type === 'button' && answered && CAMP_ONE_TEMPLATES[answered.kind].replyButtons.includes(oneLine(text)) ? oneLine(text) : '';
  const typed = !chosen && !button && saysCannotAttend(text);
  if (!chosen && !button && !typed) return false;
  // WhatsApp can hide a number; a tap on our message still shows whom we wrote to.
  const phone = phoneE164 || answered?.phone || '';

  const say = async (message, choices) => {
    if (sendingOn) {
      await whatsapp.sendMessage({
        actor: { type: 'system' }, idempotencyKey: `reply:${wamid}`, to: { waContactId }, type: 'text', purpose: 'service', text: message, choices,
        sourceModule: `${SOURCE_MODULE}-reply`, sourceRef: conversation._id,
      }).catch((err) => console.error('[camp-one] answer not sent:', err?.code || err?.message));
    }
    return true;
  };
  /** Zen then leaves this chat to the coordinator, so it does not answer their next message. */
  const leaveToTeam = (extra = {}) => whatsapp.saveAssistantState(conversation._id, { at: now.toISOString(), handedOffAt: now.toISOString(), ...extra });
  const nameChat = async (name, role) => {
    if (name && !conversation.knownAs?.name) await whatsapp.saveKnownAs(conversation._id, { name, role });
  };
  const alertUrgently = async (input) => {
    // Already noted on the camp, so for a back-out the alert sweep tries again.
    try {
      await sendCoordinatorAlert({ ...input, now });
      return true;
    } catch (err) {
      console.error(`[camp-one] ${input.event} for ${input.camp.campId || input.camp._id} not alerted:`, err?.code || err?.message);
      return false;
    }
  };

  /** The coordinator answers this one in WhatsApp Centre. */
  const askCoordinator = async (camp, message) => {
    const isHcw = !answered || TO_HCW.has(answered.kind);
    const contact = isHcw ? null : contactOf(camp || {});
    const name = (isHcw ? (camp && (!phone || isHcwOf(camp, phone)) && toProperTitleCase(oneLine(camp.hcwName))) : contact.name) || senderName;
    const role = isHcw ? 'Health Care Worker' : 'contact person';
    const state = conversation.zen || {};
    const about = `${answered?.kind || ''}:${camp?._id || ''}`;
    if (state.askedAbout === about && now.getTime() - Date.parse(state.handedOffAt) < ASKED_MS) return say(REPLIES.askedAlready);
    await nameChat(name, isHcw ? role : 'Contact person');
    await alertTeam({ conversationId: conversation._id, name, role, phone: phone ? `+${phone.replace(/^\+/, '')}` : '', message, camp, now });
    await leaveToTeam({ askedAbout: about, askedCampId: camp ? String(camp._id) : '' });
    return say(REPLIES.asked);
  };

  const cannotAttend = async (camps, words = '') => {
    for (const camp of camps) {
      const noted = await recordBackout(camp, { phone, words, now });
      await alertUrgently({ camp: noted, event: 'cannotAttend', what: backoutText(noted.hcwBackout), ref: noted.hcwBackout.at });
    }
    await nameChat(toProperTitleCase(oneLine(camps[0].hcwName)), 'Health Care Worker');
    await leaveToTeam();
    return say(REPLIES.cannotAttend);
  };

  if (button === 'Ask coordinator' || button === 'Need help') return askCoordinator(answered.camp, `Tapped ${button}${answered.isList ? ' on the list of camps' : ''}`);

  if (button === 'Running late') {
    const { camp } = answered;
    if (!camp) return askCoordinator(null, 'Tapped Running late');
    if (isClosed(camp)) return say(REPLIES.cancelled);
    if (!isHcwOf(camp, phone)) return say(REPLIES.released);
    if (hasSelfie(camp)) return say(REPLIES.started);
    const alerted = isAhead(camp, now) && await alertUrgently({ camp, event: 'runningLate', ref: `${campDay(camp)}|${camp.startTime}|${phone}` });
    if (!alerted) return askCoordinator(camp, 'Tapped Running late');
    await nameChat(toProperTitleCase(oneLine(camp.hcwName)), 'Health Care Worker');
    await leaveToTeam();
    return say(REPLIES.runningLate);
  }

  // From here on: they cannot attend.
  if (!phone) return false;
  const ahead = await campsAhead(phone, now);

  if (chosen) {
    const camps = choice.startsWith(ABSENT_ALL)
      ? ahead.filter((camp) => campDay(camp) === choice.slice(ABSENT_ALL.length))
      : ahead.filter((camp) => `${ABSENT}${camp._id}` === choice);
    // Zen explains that the camp is no longer in their list, or the message goes to the team.
    return camps.length && camps.every((camp) => isMessagedCamp(camp)) ? cannotAttend(camps) : false;
  }

  if (button) {
    if (!answered.isList) {
      const { camp } = answered;
      if (!camp) return askCoordinator(null, 'Tapped Cannot attend');
      if (isClosed(camp)) return say(REPLIES.cancelled);
      if (!isHcwOf(camp, phone)) return say(REPLIES.released);
      return ahead.some((c) => String(c._id) === String(camp._id)) ? cannotAttend([camp]) : askCoordinator(camp, 'Tapped Cannot attend');
    }
    const listed = ahead.filter((camp) => answered.campIds.includes(oneLine(camp.campId)));
    if (listed.length === 1) return cannotAttend(listed);
    if (!listed.length) return askCoordinator(answered.camp, 'Tapped Cannot attend on the list of camps');
    return askWhichCamp(listed, 'Cannot attend, and has not said which camp yet');
  }

  if (!ahead.length) return false;
  const quoted = answered && ahead.filter((camp) => (answered.isList ? answered.campIds.includes(oneLine(camp.campId)) : String(camp._id) === String(answered.camp?._id)));
  const pool = quoted?.length ? quoted : ahead;
  // "kal", "15-01" or a doctor's name. A date with no camp of theirs goes to the coordinator instead of being guessed.
  const { searchCamps } = await import('../zen/zen.whatsapp.js');
  const named = searchCamps(pool, text, now) ?? pool;
  // They may mean a camp of a client these messages are not on for: Zen or the team asks them.
  if (!named.length || !named.every((camp) => isMessagedCamp(camp))) return false;
  if (named.length === 1) return cannotAttend(named, type === 'text' ? text : '');
  return askWhichCamp(named, text);

  /** The coordinator hears at once, in case the HCW never picks one. */
  async function askWhichCamp(camps, message) {
    const name = toProperTitleCase(oneLine(camps[0].hcwName));
    await nameChat(name, 'Health Care Worker');
    await alertTeam({ conversationId: conversation._id, name, role: 'Health Care Worker', phone: `+${phone.replace(/^\+/, '')}`, message, camp: camps[0], now });
    return say(REPLIES.whichCamp, campChoices(camps));
  }
}

let started = false;

/** Started by the server after startCampOneMessages, which decides whether the messages are on. */
export function startCampOneReplies() {
  if (started) return;
  started = true;
  whatsapp.registerReplyHandler((reply) => answerCampOneReply(reply));
}
