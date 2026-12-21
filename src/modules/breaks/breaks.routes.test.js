import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../../app.js';

async function withApp(t) {
  const server = createApp().listen(0);
  await new Promise((done) => { server.once('listening', done); });
  t.after(() => server.close());
  return async (path, method = 'GET') => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/v1${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: method === 'GET' ? undefined : '{}' });
    return { status: res.status, body: await res.json() };
  };
}

test('switched off: says so without a login, and every other call is closed', async (t) => {
  delete process.env.BREAK_MONITORING_ENABLED;
  const call = await withApp(t);
  assert.deepEqual((await call('/breaks/me')).body, { data: { enabled: false } });
  for (const [path, method] of [['/breaks/board'], ['/breaks/start', 'POST'], ['/break-helper/join', 'POST'], ['/break-helper/report', 'POST']]) {
    assert.equal((await call(path, method)).status, 404, path);
  }
});

test('switched on: people need a login and PCs need a key', async (t) => {
  process.env.BREAK_MONITORING_ENABLED = 'true';
  t.after(() => { delete process.env.BREAK_MONITORING_ENABLED; });
  const call = await withApp(t);
  for (const [path, method] of [['/breaks/me'], ['/breaks/board'], ['/breaks/summary'], ['/breaks/export'], ['/breaks/marks', 'PUT'], ['/breaks/devices', 'POST'], ['/breaks/office', 'PUT'], ['/break-helper/report', 'POST']]) {
    assert.equal((await call(path, method)).status, 401, path);
  }
  assert.equal((await call('/break-helper/join', 'POST')).status, 400);
});
