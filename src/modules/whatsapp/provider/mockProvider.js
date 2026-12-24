/**
 * In-memory provider for local development and tests (ADR-002).
 * Behaves like Meta: returns wamids, can be programmed to fail per call.
 *
 *   const mock = createMockProvider();
 *   mock.failNext({ kind: 'rate_limited', code: '130429' });
 *   mock.sent  → every payload accepted
 */
import crypto from 'crypto';
import { ProviderError } from './errors.js';

const DEFAULT_TEMPLATES = [
  {
    id: 'mock-tpl-1',
    name: 'camp_reminder',
    language: 'en',
    status: 'APPROVED',
    category: 'UTILITY',
    components: [
      { type: 'HEADER', format: 'TEXT', text: 'Camp reminder' },
      {
        type: 'BODY',
        text: 'Hello {{1}}, this is a reminder for the camp at {{2}} on {{3}}. Reply STOP to opt out.',
        example: { body_text: [['Asha', 'Pune', '14 Dec 2026']] },
      },
      { type: 'FOOTER', text: 'TYLO ONE' },
    ],
  },
  {
    id: 'mock-tpl-2',
    name: 'hello_world',
    language: 'en_US',
    status: 'APPROVED',
    category: 'UTILITY',
    components: [{ type: 'BODY', text: 'Hello from TYLO ONE. How can we help you today?' }],
  },
  {
    id: 'mock-tpl-3',
    name: 'festive_offer',
    language: 'en',
    status: 'PENDING',
    category: 'MARKETING',
    components: [{ type: 'BODY', text: 'Hi {{1}}, our new health camp programme starts soon.' }],
  },
  {
    id: 'mock-tpl-4',
    name: 'camp_consent_link',
    language: 'en',
    status: 'APPROVED',
    category: 'UTILITY',
    components: [{
      type: 'BODY',
      text: 'A health camp needs your consent: {{1}}. Please read the details and respond here: {{2}}. If you do not know about this camp, please ignore this message.',
    }],
  },
  {
    id: 'mock-tpl-5',
    name: 'camp_consent_on_record',
    language: 'en',
    status: 'APPROVED',
    category: 'UTILITY',
    components: [{
      type: 'BODY',
      text: 'A health camp is being held under the consent you gave us earlier: {{1}}. You do not need to do anything. To see the details or to say no, open {{2}}. You get this message for every such camp.',
    }],
  },
];

export function createMockProvider({ templates = DEFAULT_TEMPLATES, latencyMs = 0 } = {}) {
  const queue = [];
  const sent = [];
  const reads = [];
  const uploads = [];

  async function maybeFail(op) {
    if (latencyMs) await new Promise((r) => setTimeout(r, latencyMs));
    const idx = queue.findIndex((f) => !f.op || f.op === op);
    if (idx < 0) return;
    const [failure] = queue.splice(idx, 1);
    if (typeof failure.run === 'function') return failure.run();
    throw new ProviderError(failure.message || `Mock ${failure.kind} failure`, {
      kind: failure.kind || 'permanent',
      code: failure.code || 'MOCK',
      httpStatus: failure.httpStatus || 0,
    });
  }

  return {
    name: 'mock',
    sent,
    reads,
    uploads,
    templates,
    /** Queue a failure for the next call of `op` (default any op). */
    failNext(failure = {}) {
      queue.push(failure);
      return this;
    },
    reset() {
      queue.length = 0;
      sent.length = 0;
      reads.length = 0;
      uploads.length = 0;
    },
    async sendMessage(payload) {
      await maybeFail('sendMessage');
      const wamid = `wamid.MOCK${crypto.randomBytes(12).toString('hex').toUpperCase()}`;
      sent.push({ wamid, payload: structuredClone(payload), at: new Date().toISOString() });
      return { wamid, contactWaId: payload.to, raw: { messages: [{ id: wamid }] } };
    },
    async listTemplates() {
      await maybeFail('listTemplates');
      return { templates: structuredClone(templates), nextCursor: '' };
    },
    async uploadMedia(file) {
      await maybeFail('uploadMedia');
      uploads.push(file);
      return `MOCKMEDIA${uploads.length}`;
    },
    async markRead(wamid) {
      await maybeFail('markRead');
      reads.push(wamid);
      return { ok: true };
    },
  };
}
