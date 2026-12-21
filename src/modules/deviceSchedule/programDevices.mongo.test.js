import test from 'node:test';
import assert from 'node:assert/strict';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import { configurePersistence } from '../../store/persistence.js';
import { CampOpsClient } from '../campOps/campOps.model.js';
import { DeviceMaster } from '../devices/device.model.js';
import { listProgrammeDeviceRequirements, replaceProgrammeDeviceRequirements } from './clientMapping.js';

test('device types of a programme save on a single MongoDB server, as strict as Production', async (t) => {
  const server = await MongoMemoryServer.create();
  const connection = await mongoose.createConnection(server.getUri()).asPromise();
  configurePersistence({ backend: 'mongo', db: connection.db });
  process.env.REQUIRE_SCHEDULE_TX = 'true';
  t.after(async () => {
    delete process.env.REQUIRE_SCHEDULE_TX;
    await connection.close();
    await server.stop();
  });
  const client = await CampOpsClient.create({ name: 'Acme' });
  const [a, b] = await Promise.all(['Glucometer', 'BMD Machine'].map((name) => DeviceMaster.create({ name, isActive: true, isDeleted: false })));
  const save = (...devices) => replaceProgrammeDeviceRequirements({
    clientMasterId: 'm1', clientId: String(client._id), requirements: devices.map((d) => ({ deviceMasterId: String(d._id) })),
  });
  const names = async () => (await listProgrammeDeviceRequirements('m1')).map((row) => row.deviceMasterName).sort();

  await save(a, b);
  assert.deepEqual(await names(), ['BMD Machine', 'Glucometer']);
  await save(b);
  assert.deepEqual(await names(), ['BMD Machine']);
  await save();
  assert.deepEqual(await names(), []);
});
