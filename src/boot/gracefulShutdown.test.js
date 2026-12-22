import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { installGracefulShutdown } from './gracefulShutdown.js';

const quiet = { warn() {}, error() {} };

test('a request in progress finishes before the process exits', async () => {
  let release;
  const server = http.createServer((_req, res) => { release = () => res.end('done'); });
  await new Promise((resolve) => server.listen(0, resolve));
  const exits = [];
  let closed = false;
  const shutdown = installGracefulShutdown(server, {
    signals: [],
    log: quiet,
    onClose: async () => { closed = true; },
    exit: (code) => exits.push(code),
  });

  const pending = fetch(`http://127.0.0.1:${server.address().port}/`).then((r) => r.text());
  await new Promise((r) => setTimeout(r, 50));
  const stopping = shutdown('SIGTERM');
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(exits, [], 'must not exit while a request is still running');
  release();
  assert.equal(await pending, 'done');
  await stopping;
  assert.equal(closed, true);
  assert.deepEqual(exits, [0]);
});

test('gives up after the time limit', async () => {
  const server = http.createServer(() => { /* never answers */ });
  await new Promise((resolve) => server.listen(0, resolve));
  const exits = [];
  const shutdown = installGracefulShutdown(server, { signals: [], log: quiet, timeoutMs: 100, exit: (c) => exits.push(c) });
  const req = fetch(`http://127.0.0.1:${server.address().port}/`).catch(() => {});
  await new Promise((r) => setTimeout(r, 50));
  void shutdown('SIGTERM');
  await new Promise((r) => setTimeout(r, 250));
  assert.deepEqual(exits, [0]);
  server.closeAllConnections();
  await req;
});
