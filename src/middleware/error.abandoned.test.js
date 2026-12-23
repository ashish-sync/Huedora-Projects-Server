import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import express from 'express';
import { errorHandler, isAbandonedDownload } from './error.js';

/** Serves one route, lets the visitor act, and returns the error with what the handler made of it. */
async function run(send, visit) {
  const app = express();
  let seen;
  const failed = new Promise((resolve) => { seen = resolve; });
  app.get('/file', (req, res, next) => { send(res, req).catch(next); });
  app.use((err, req, res, next) => {
    const abandoned = isAbandonedDownload(err, req, res);
    const logged = [];
    const original = console.error;
    console.error = (...args) => logged.push(args);
    try {
      errorHandler(err, req, res, next);
    } catch {
      /* the reply had already started */
    } finally {
      console.error = original;
    }
    seen({ code: err.code, abandoned, counted: logged.length > 0 });
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => { server.once('listening', resolve); });
  const request = http.get({ host: '127.0.0.1', port: server.address().port, path: '/file' }, (res) => {
    res.on('error', () => {});
    visit.response?.(res);
  });
  request.on('error', () => {});
  visit.request?.(request);
  try {
    return await failed;
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

const leaveHalfway = { response: (res) => res.once('data', () => res.destroy()) };
const stay = { response: (res) => res.resume() };
const endless = () => new Readable({ read() { this.push(Buffer.alloc(64 * 1024)); } });

test('leaving while a file on disk loads is not a server error', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tylo-abandoned-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'photo.bin');
  fs.writeFileSync(file, Buffer.alloc(40 * 1024 * 1024));
  const out = await run((res) => new Promise((resolve, reject) => {
    res.sendFile(file, (err) => (err ? reject(err) : resolve()));
  }), leaveHalfway);
  assert.deepEqual(out, { code: 'ECONNABORTED', abandoned: true, counted: false });
});

test('leaving while a cloud file loads is not a server error', async () => {
  const out = await run((res) => pipeline(endless(), res), leaveHalfway);
  assert.deepEqual(out, { code: 'ERR_STREAM_PREMATURE_CLOSE', abandoned: true, counted: false });
});

test('leaving before the file starts is not a server error', async () => {
  const out = await run(async (res) => {
    await new Promise((resolve) => { res.once('close', resolve); });
    await pipeline(endless(), res);
  }, { request: (request) => setTimeout(() => request.destroy(), 50) });
  assert.equal(out.abandoned, true, out.code);
  assert.equal(out.counted, false);
});

test('cloud storage breaking part way still counts', async () => {
  // A real second server stands in for the storage and drops the connection.
  const storage = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Length': 1_000_000 });
    res.write(Buffer.alloc(1000), () => setTimeout(() => res.destroy(), 30));
  });
  storage.listen(0, '127.0.0.1');
  await new Promise((resolve) => { storage.once('listening', resolve); });
  try {
    const out = await run(async (res) => {
      const body = await new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port: storage.address().port }, resolve).on('error', reject);
      });
      await pipeline(body, res);
    }, stay);
    assert.deepEqual(out, { code: 'ECONNRESET', abandoned: false, counted: true });
  } finally {
    storage.close();
  }
});

test('storage refusing, or a timeout while the viewer waits, still counts', async () => {
  for (const code of ['AccessDenied', 'ECONNABORTED']) {
    const out = await run(async () => { throw Object.assign(new Error('storage failed'), { code }); }, stay);
    assert.deepEqual(out, { code, abandoned: false, counted: true });
  }
});
