/** Modules that act on the answers to their own messages, such as the birthday card's buttons. */
const handlers = [];

/** `handle({ type, text, choice, contextWamid, wamid, phoneE164, waContactId, conversation, senderName, sendingOn })` returns true when nobody else needs to answer. */
export function registerReplyHandler(handle) {
  handlers.push(handle);
}

export async function handledByModule(reply) {
  for (const handle of handlers) {
    try {
      if (await handle(reply)) return true;
    } catch (err) {
      console.error('[whatsapp] a reply handler failed:', err?.code || err?.message);
    }
  }
  return false;
}
