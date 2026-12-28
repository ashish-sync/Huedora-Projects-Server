/**
 * Public API of the WhatsApp Centre module (ADR-001).
 * Other TYLO ONE modules must import only from here.
 *
 *   import { whatsapp } from '../whatsapp/index.js';
 *   await whatsapp.sendMessage({ ...see engine/messagingEngine.js });
 */
import { sendMessage, previewRecipient } from './engine/messagingEngine.js';
import { canSendFile, registerCardMaker } from './engine/outboundFile.js';
import { PolicyViolation } from './engine/policy.js';
import { CONSENT_STATUS, PURPOSE, MESSAGE_STATUS, WA_ERROR } from './whatsapp.constants.js';
import {
  countOutbound, findMessageByWamid, getMessage, lastTeamSender, listDeliverableMessages, listUnsettledMessages, outboundMessageId, settleMessage,
} from './messages.service.js';
import { conversationAccessFor } from './conversationAccess.js';
import { getConversation, markWaiting, saveAssistantState, saveKnownAs, saveProgramme } from './conversations.service.js';
import { getSettings } from './whatsapp.model.js';
import { recordConsent, recordOptOut, resolveWaContact } from './contacts.service.js';
import { registerReplyHandler } from './webhook/replyHandlers.js';
import { findTemplate } from './templates.service.js';

/** The message a system caller already created with this key, if any. */
function findSystemMessage({ sourceModule, idempotencyKey }) {
  return getMessage(outboundMessageId({ sourceModule, actorScope: 'system', idempotencyKey }));
}

/**
 * True when sending is on and Meta has approved this template with this many values. A template Meta
 * counts as marketing, or with a picture on top, is ready only for callers that say they handle it.
 */
async function isTemplateReady({ name, language, paramCount, hasLinkButton = false, hasImage = false, allowMarketing = false, replyButtons = [] }) {
  if (!(await getSettings())?.enabled) return false;
  const row = await findTemplate(name, language);
  return Boolean(row)
    && row.status === 'APPROVED'
    && !row.remoteMissingAt
    && Boolean(row.analysis?.supportedInPhase1)
    && Boolean(row.analysis.imageHeader) === hasImage
    && (allowMarketing || row.category !== 'MARKETING')
    && row.analysis.bodyParamCount === paramCount
    && !row.analysis.headerParamCount
    && Boolean(row.analysis.linkButton) === hasLinkButton
    && replyButtons.every((text) => row.analysis.buttons?.some((b) => b.type === 'QUICK_REPLY' && b.text === text));
}

/**
 * Notes that this person agreed to greetings, as ticked on their record. Someone who later said stop
 * stays stopped: a tick never overrides an answer they gave on WhatsApp.
 */
async function noteGreetingConsent({ phoneE164, name, evidence }) {
  const contact = await resolveWaContact({ phoneE164, displayName: name, source: 'directory' });
  if (contact.optedOut || contact.consents?.marketing) return;
  await recordConsent({
    waContactId: contact._id, purpose: PURPOSE.MARKETING, status: CONSENT_STATUS.GRANTED, basis: 'explicit_consent', source: 'record_tick', evidence,
  });
}

/** They asked for no more greetings. Camp and other service messages still reach them. */
function stopGreetings({ waContactId, reason }) {
  return recordOptOut({ waContactId, source: 'greeting_button', reason, purposeOnly: PURPOSE.MARKETING });
}

export const whatsapp = Object.freeze({
  sendMessage,
  canSendFile,
  registerCardMaker,
  previewRecipient,
  getMessage,
  findSystemMessage,
  listDeliverableMessages,
  isTemplateReady,
  noteGreetingConsent,
  stopGreetings,
  registerReplyHandler,
  listUnsettledMessages,
  settleMessage,
  countOutbound,
  findByWamid: findMessageByWamid,
  lastTeamSender,
  saveAssistantState,
  markWaiting,
  saveKnownAs,
  saveProgramme,
  getConversation,
  conversationAccessFor,
});

export { PolicyViolation, PURPOSE, MESSAGE_STATUS, WA_ERROR };
