import { MongoMemoryServer } from 'mongodb-memory-server';
import { MongoClient } from 'mongodb';
import { configurePersistence } from '../../store/persistence.js';
import { runPackageSuite } from './logistics.package.suite.js';

let server;
let client;
runPackageSuite({
  async connect() {
    server = await MongoMemoryServer.create();
    client = new MongoClient(server.getUri());
    await client.connect();
    configurePersistence({ backend: 'mongo', db: client.db('package') });
  },
  async close() {
    await client?.close();
    await server?.stop();
  },
});
