import test from 'node:test';
import assert from 'node:assert/strict';
import { freshWorld } from './modules/whatsapp/testing/harness.js';
import { env } from './config/env.js';
import { ensureSeed } from './seed.js';

test('the server starts without the first-admin settings, as after they are removed from .env', async () => {
  await freshWorld('file');
  const saved = [env.bootstrapAdminEmail, env.bootstrapAdminPassword];
  Object.assign(env, { bootstrapAdminEmail: '', bootstrapAdminPassword: '' });
  try {
    await assert.doesNotReject(ensureSeed());
  } finally {
    [env.bootstrapAdminEmail, env.bootstrapAdminPassword] = saved;
  }
});
