/**
 * Shared test harness: runs WhatsApp suites against the JSON file store AND a real MongoDB
 * (mongodb-memory-server) with the production unique indexes. Not a test file itself.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { configurePersistence } from '../../../store/persistence.js';
import { WHATSAPP_INDEX_SPECS } from '../whatsapp.indexes.js';
import { mongoIndexOptions, mongoCollectionName } from '../../../store/persistence.js';
import { setWhatsAppProviderForTests } from '../provider/index.js';
import { createMockProvider } from '../provider/mockProvider.js';
import { resetDispatcherForTests } from '../engine/dispatcher.js';
import { wireWhatsAppEngine } from '../engine/pump.js';
import { updateSettings } from '../whatsapp.model.js';
import { syncTemplates } from '../templates.service.js';

export const TEST_ENV = {
  WHATSAPP_PROVIDER: 'mock',
  // Never the developer's own key from .env.
  WHATSAPP_ACCESS_TOKEN: '',
  WHATSAPP_PII_PEPPER: 'test-pepper-0123456789',
  WHATSAPP_PHONE_NUMBER_ID: '100000000000001',
  WHATSAPP_WABA_ID: '200000000000002',
  WHATSAPP_APP_SECRET: 'test-app-secret',
  WHATSAPP_VERIFY_TOKEN: 'verify-me-please',
  WHATSAPP_PUMP_ENABLED: 'false',
  WHATSAPP_AUTO_KICK: 'false',
  WHATSAPP_CAMP_INGEST_PHONE_NUMBER_ID: '',
};
Object.assign(process.env, TEST_ENV);

let mongo = null;
let mongoClient = null;

async function startMongo() {
  if (mongoClient) return mongoClient;
  const { MongoMemoryServer } = await import('mongodb-memory-server');
  const { MongoClient } = await import('mongodb');
  mongo = await MongoMemoryServer.create();
  mongoClient = new MongoClient(mongo.getUri());
  await mongoClient.connect();
  return mongoClient;
}

export async function stopBackends() {
  if (mongoClient) await mongoClient.close().catch(() => {});
  if (mongo) await mongo.stop().catch(() => {});
  mongoClient = null;
  mongo = null;
}

let dbCounter = 0;

/**
 * Fresh, isolated store for one test.
 * @param {'file'|'mongo'} backend
 */
export async function freshStore(backend) {
  if (backend === 'mongo') {
    const client = await startMongo();
    dbCounter += 1;
    const db = client.db(`wa_test_${process.pid}_${dbCounter}`);
    configurePersistence({ backend: 'mongo', db });
    for (const spec of WHATSAPP_INDEX_SPECS) {
      const col = db.collection(mongoCollectionName(spec.name));
      for (const idx of spec.indexes) await col.createIndex(idx.key, mongoIndexOptions(idx));
    }
    return { backend, db };
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tylo-wa-'));
  configurePersistence({ backend: 'file', dataDirectory: dir });
  return { backend, dir };
}

/** Store + mock provider + enabled settings + synced templates. */
export async function freshWorld(backend, { enabled = true, sync = true } = {}) {
  Object.assign(process.env, TEST_ENV);
  const store = await freshStore(backend);
  const provider = createMockProvider();
  setWhatsAppProviderForTests(provider);
  resetDispatcherForTests();
  wireWhatsAppEngine();
  await updateSettings({ enabled });
  if (sync) await syncTemplates();
  return { ...store, provider };
}

export const SYSTEM_ACTOR = { type: 'system' };

export function userActor(perms = ['whatsapp:read', 'whatsapp:send'], id = 'user-1') {
  return { type: 'user', id, email: `${id}@tylo.test`, name: `User ${id}`, permissions: new Set(perms) };
}

export async function waitFor(predicate, { timeoutMs = 3000, stepMs = 20 } = {}) {
  const start = Date.now();
  for (;;) {
    const v = await predicate();
    if (v) return v;
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

/** Run `fn(backend)` for both backends as node:test subtests; Mongo skipped if unavailable. */
export function bothBackends(t, name, fn) {
  return Promise.all([]).then(async () => {
    await t.test(`${name} [file]`, () => fn('file'));
    await t.test(`${name} [mongo]`, async (st) => {
      try {
        await startMongo();
      } catch (err) {
        st.skip(`mongodb-memory-server unavailable: ${err.message}`);
        return;
      }
      await fn('mongo');
    });
  });
}

/** Build a Meta-shaped webhook payload. */
export function metaPayload({ phoneNumberId = TEST_ENV.WHATSAPP_PHONE_NUMBER_ID, messages = [], statuses = [], contacts = [] } = {}) {
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: TEST_ENV.WHATSAPP_WABA_ID,
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { display_phone_number: '15550001111', phone_number_id: phoneNumberId },
              ...(contacts.length ? { contacts } : {}),
              ...(messages.length ? { messages } : {}),
              ...(statuses.length ? { statuses } : {}),
            },
          },
        ],
      },
    ],
  };
}

export function inboundText({ from = '919876543210', id = 'wamid.IN1', text = 'Hello', ts = Math.floor(Date.now() / 1000) } = {}) {
  return { from, id, timestamp: String(ts), type: 'text', text: { body: text } };
}

export function statusEvent({ id, status, ts = Math.floor(Date.now() / 1000), errors = null, pricing = null }) {
  return {
    id,
    status,
    timestamp: String(ts),
    recipient_id: '919876543210',
    ...(pricing ? { pricing } : {}),
    ...(errors ? { errors } : {}),
  };
}
