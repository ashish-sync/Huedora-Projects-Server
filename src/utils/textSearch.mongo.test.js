import test from 'node:test';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { MongoClient } from 'mongodb';
import { configurePersistence } from '../store/persistence.js';
import { runTextSearchSuite } from './textSearch.suite.js';

let server;
let client;

runTextSearchSuite({
  async connect() {
    server = await MongoMemoryServer.create();
    client = new MongoClient(server.getUri());
    await client.connect();
    configurePersistence({ backend: 'mongo', db: client.db('text_search') });
  },
});
test.after(async () => {
  await client?.close();
  await server?.stop();
});
