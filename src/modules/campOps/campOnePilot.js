/**
 * Which clients the Camp One messages are on for: CAMP_ONE_MESSAGES_CLIENTS on the server.
 * Empty means nobody, so switching the messages on by itself never writes to anyone.
 */
import { env } from '../../config/env.js';
import { oneLine } from './campMessageLayout.js';

const key = (value) => oneLine(value).toLowerCase();

/** 'all', or the client names and ids given, in lower case. Names can have commas, so ";" separates them. */
export function messagedClients(setting = env.campOneMessagesClients) {
  if (key(setting) === 'all') return 'all';
  return new Set(String(setting ?? '').split(';').map(key).filter(Boolean));
}

/** Whether this camp's client gets the messages. The whole name must match, never a part of it. */
export function isMessagedCamp(camp, clients = messagedClients()) {
  if (clients === 'all') return true;
  return [camp?.clientId, camp?.clientName].some((value) => key(value) && clients.has(key(value)));
}

/** Keeps the camps whose client gets the messages. */
export function onlyMessaged(camps) {
  const clients = messagedClients();
  return camps.filter((camp) => isMessagedCamp(camp, clients));
}
