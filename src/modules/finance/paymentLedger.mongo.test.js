import test from 'node:test';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { MongoClient } from 'mongodb';
import { configurePersistence } from '../../store/persistence.js';
import { runPaymentLedgerSuite } from './paymentLedger.suite.js';

let server;
let client;
let run = 0;

test.before(async () => {
  server = await MongoMemoryServer.create();
  client = new MongoClient(server.getUri());
  await client.connect();
});
test.after(async () => {
  await client?.close();
  await server?.stop();
});

runPaymentLedgerSuite({
  async connect() {
    run += 1;
    configurePersistence({ backend: 'mongo', db: client.db(`payment_ledger_${run}`) });
  },
});
