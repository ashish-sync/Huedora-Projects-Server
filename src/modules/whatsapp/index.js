/**
 * Public API of the WhatsApp Centre module (ADR-001).
 * Other TYLO ONE modules must import only from here.
 *
 *   import { whatsapp } from '../whatsapp/index.js';
 *   await whatsapp.sendMessage({ ...see engine/messagingEngine.js });
 */
import { sendMessage, previewRecipient } from './engine/messagingEngine.js';
import { PolicyViolation } from './engine/policy.js';
import { PURPOSE, MESSAGE_STATUS, WA_ERROR } from './whatsapp.constants.js';
import {
  countOutbound, findMessageByWamid, getMessage, lastTeamSender, listDeliverableMessages, outboundMessageId,
} from './messages.service.js';
import { markWaiting, saveAssistantState, saveKnownAs } from './conversations.service.js';
import { getSettings } from './whatsapp.model.js';
import { findTemplate, presentTemplate } from './templates.service.js';

/** The message a system caller already created with this key, if any. */
function findSystemMessage({ sourceModule, idempotencyKey }) {
  return getMessage(outboundMessageId({ sourceModule, actorScope: 'system', idempotencyKey }));
}

/** True when sending is on and Meta has approved this template, not as marketing, with this many values. */
async function isTemplateReady({ name, language, paramCount, hasLinkButton = false }) {
  if (!(await getSettings())?.enabled) return false;
  const row = await findTemplate(name, language);
  return Boolean(row)
    && presentTemplate(row).usable
    && row.category !== 'MARKETING'
    && row.analysis.bodyParamCount === paramCount
    && !row.analysis.headerParamCount
    && Boolean(row.analysis.linkButton) === hasLinkButton;
}

export const whatsapp = Object.freeze({
  sendMessage,
  previewRecipient,
  getMessage,
  findSystemMessage,
  listDeliverableMessages,
  isTemplateReady,
  countOutbound,
  findByWamid: findMessageByWamid,
  lastTeamSender,
  saveAssistantState,
  markWaiting,
  saveKnownAs,
});

export { PolicyViolation, PURPOSE, MESSAGE_STATUS, WA_ERROR };
