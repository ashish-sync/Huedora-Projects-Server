/** Who may use Break Monitoring: the on/off switch, the office network and the PC keys. */
import crypto from 'node:crypto';
import net from 'node:net';
import { env } from '../../config/env.js';
import { AppError } from '../../utils/helpers.js';
import { findDevice, readOfficeIps, saveOfficeIps } from './breaks.store.js';

/** Off unless BREAK_MONITORING_ENABLED=true is set on the server. */
export const isEnabled = () => String(process.env.BREAK_MONITORING_ENABLED || '').toLowerCase() === 'true';

export function requireEnabled(_req, _res, next) {
  next(isEnabled() ? undefined : new AppError('Break Monitoring is switched off', 404, 'NOT_FOUND'));
}

const cleanIp = (ip) => String(ip || '').trim().replace(/^::ffff:/i, '');
const isThisComputer = (ip) => ip === '::1' || ip.startsWith('127.');

function isPrivate(ip) {
  return isThisComputer(ip) || /^(10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|f[cd]|fe80:)/i.test(ip);
}

/** IPv6 gives every PC its own address; the first half is the office's. */
function networkOf(ip) {
  if (!net.isIPv6(ip)) return ip;
  const [head, tail = ''] = ip.toLowerCase().split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = ip.includes('::') ? [...left, ...Array(8 - left.length - right.length).fill('0'), ...right] : left;
  return groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':');
}

export const sameNetwork = (a, b) => networkOf(cleanIp(a)) === networkOf(cleanIp(b));

let cached = { until: 0, ips: [] };

export async function officeIps() {
  if (cached.until < Date.now()) cached = { until: Date.now() + 15_000, ips: await readOfficeIps() };
  return cached.ips;
}

export async function setOfficeIp(rawIp) {
  const ip = cleanIp(rawIp);
  if (!net.isIP(ip)) throw new AppError('Enter a valid internet address, for example 203.0.113.10', 400, 'INVALID_IP');
  if (env.isProd && isPrivate(ip)) {
    throw new AppError('This is a private address, not your office internet address. Ask your internet provider for it.', 400, 'PRIVATE_IP');
  }
  await saveOfficeIps([ip]);
  cached = { until: 0, ips: [] };
  return ip;
}

export async function isAtOffice(req) {
  const ip = cleanIp(req.ip);
  if (!env.isProd && isThisComputer(ip)) return true;
  return (await officeIps()).some((office) => sameNetwork(office, ip));
}

export async function requireOffice(req, _res, next) {
  try {
    next((await isAtOffice(req)) ? undefined : new AppError('Break Monitoring opens only on the office network', 403, 'NOT_AT_OFFICE'));
  } catch (err) {
    next(err);
  }
}

export const hash = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');

const CODE_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
/** A short code people can type, with no look-alike letters. */
export const newCode = () => Array.from({ length: 10 }, () => CODE_LETTERS[crypto.randomInt(CODE_LETTERS.length)]).join('');
export const newSecret = () => crypto.randomBytes(32).toString('hex');

/** The PC's key is "<user id>.<secret>"; only a hash of the secret is stored. */
export async function requireDevice(req, _res, next) {
  try {
    const [, userId = '', secret = ''] = /^Bearer ([\w-]+)\.([a-f0-9]{64})$/.exec(req.headers.authorization || '') || [];
    const device = userId ? await findDevice(userId) : null;
    const ok = device?.keyHash && crypto.timingSafeEqual(Buffer.from(device.keyHash), Buffer.from(hash(secret)));
    if (!ok) throw new AppError('This PC is not approved', 401, 'UNAUTHORIZED');
    req.device = device;
    next();
  } catch (err) {
    next(err);
  }
}
