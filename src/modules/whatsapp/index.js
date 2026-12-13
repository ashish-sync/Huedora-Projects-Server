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
import { getMessage } from './messages.service.js';

export const whatsapp = Object.freeze({
  sendMessage,
  previewRecipient,
  getMessage,
});

export { PolicyViolation, PURPOSE, MESSAGE_STATUS, WA_ERROR };
