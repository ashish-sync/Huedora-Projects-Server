/**
 * Checks how the AI reads WhatsApp messages, with the real AI and made-up camps. Sends no WhatsApp:
 *   node scripts/zen-eval/whatsapp.js
 * Uses the AI key in .env, one request every 5 seconds (free keys allow 15 a minute).
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { env } from '../../src/config/env.js';
import { clearPersistenceCache, configurePersistence, hydratePersistence } from '../../src/store/persistence.js';
import { readMessage } from '../../src/modules/zen/zen.whatsapp.read.js';
import { campsRead } from '../../src/modules/zen/zen.whatsapp.js';

env.zenWhatsAppAiEnabled = true;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zen-wa-eval-'));
configurePersistence({ backend: 'file', dataDirectory: dir });
await hydratePersistence();

const now = new Date('2027-01-12T10:30:00+05:30'); // a Tuesday
const camps = [
  ['BMD-0101', 'Rao', '2027-01-12', 'Pune'], ['BMD-0102', 'Dr. Mehta', '2027-01-13', 'Pune'], ['BMD-0103', 'Iyer', '2027-01-13', 'Nagpur'],
  ['BMD-0104', 'Sunita Kulkarni', '2027-01-11', 'Pune'], ['BMD-0105', 'Shetty', '2027-01-16', 'Mumbai'],
].map(([campId, doctorName, campDate, city]) => ({ campId, doctorName, campDate, city, clientName: 'Lotus Pharma', hcwName: 'Asha Patil' }));

/** Messages the free rules cannot follow: what is wanted, the camps it should find (last digits; null = none named) */
const CASES = [
  ['parso kaun aayegi nagpur mein', 'camps', ''],
  ['tomorrow nagpur who is visiting', 'camps', '3'],
  ['koi aa raha hai saturday ko mumbai', 'camps', '5'],
  ['has she reached or not yet', 'camps', null],
  ['mujhe tasveer bhej dijiye', 'files', undefined],
  ['is baar kitne logon ki jaanch hui', 'summary', undefined],
  ['nobody is picking up and people are standing outside', 'coordinator', undefined],
  ['11 baje kar do please', 'coordinator', undefined],
  ['do you also sell glucose machines', null, undefined],
];

const sent = [];
const tokens = [];
const spy = async (url, init) => {
  sent.push(String(init.body));
  const res = await globalThis.fetch(url, init);
  if (res.ok) tokens.push((await res.clone().json()).usageMetadata?.totalTokenCount || 0);
  return res;
};
let right = 0;
for (const [message, wants, found] of CASES) {
  const started = Date.now();
  const read = await readMessage({ input: message, camps, now, fetchImpl: spy });
  const ms = Date.now() - started;
  const got = read && campsRead(camps, read, now)?.map((c) => c.campId.slice(-1)).join('');
  const ok = (read?.wants ?? null) === wants && (found === undefined || (got ?? null) === found);
  right += ok ? 1 : 0;
  console.log(`${ok ? 'PASS' : 'MISS'} ${ms} ms  ${message}\n      ${JSON.stringify(read)}  camps: ${got ?? '-'}`);
  await new Promise((r) => setTimeout(r, Math.max(0, 5000 - ms)));
}
const leaks = sent.filter((body) => /Rao\b|Mehta|Iyer|Kulkarni|Shetty|Lotus|Asha/i.test(JSON.parse(body).contents[0].parts[0].text)).length;
console.log(`\n${right}/${CASES.length} right; AI requests ${sent.length}; containing a name: ${leaks}; tokens per message: ${Math.round(tokens.reduce((a, b) => a + b, 0) / (tokens.length || 1))}`);
clearPersistenceCache();
fs.rmSync(dir, { recursive: true, force: true });
process.exit(0);
