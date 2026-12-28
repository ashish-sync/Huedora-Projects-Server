import test from 'node:test';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { MongoClient } from 'mongodb';
import { configurePersistence } from '../../store/persistence.js';
import { runBuzzCleanupSuite } from './buzzQuarterlyCleanup.suite.js';

let server;
let client;

runBuzzCleanupSuite({
  async connect() {
    server = await MongoMemoryServer.create();
    client = new MongoClient(server.getUri());
    await client.connect();
    configurePersistence({ backend: 'mongo', db: client.db('buzz_cleanup') });
  },
});
test.after(async () => {
  await client?.close();
  await server?.stop();
});
