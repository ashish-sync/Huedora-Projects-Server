import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import jwt from 'jsonwebtoken';
import {
  relativeUploadPathFromUrl,
  relativeUploadPathFromSignedUrl,
  signUploadFileUrl,
  toSignedUploadUrl,
  toDurableUploadUrl,
} from './file.routes.js';
import { env } from '../../config/env.js';
import { createApp } from '../../app.js';

function requestApp(app, method, urlPath) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port,
          path: urlPath,
          method,
          headers: { connection: 'close' },
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            server.close();
            resolve({
              status: res.statusCode,
              headers: res.headers,
              body: Buffer.concat(chunks).toString('utf8'),
            });
          });
        }
      );
      req.on('error', (err) => {
        server.close();
        reject(err);
      });
      req.end();
    });
  });
}

describe('file upload URL signing', () => {
  it('extracts relative paths from /uploads URLs', () => {
    assert.equal(relativeUploadPathFromUrl('/uploads/contacts/a.pdf'), 'contacts/a.pdf');
    assert.equal(
      relativeUploadPathFromUrl('https://api.example.com/uploads/camp-ops/x%20y.pdf'),
      'camp-ops/x y.pdf'
    );
    assert.equal(relativeUploadPathFromUrl('/api/v1/files/signed?token=abc'), '');
  });

  it('converts stored upload paths to signed file links', () => {
    const signed = toSignedUploadUrl('/uploads/logistics/demo.pdf');
    assert.match(signed, /^\/api\/v1\/files\/signed\?token=/);
    const token = decodeURIComponent(signed.split('token=')[1]);
    const payload = jwt.verify(token, env.jwtAccessSecret);
    assert.equal(payload.kind, 'file');
    assert.equal(payload.path, 'logistics/demo.pdf');
  });

  it('decodes oddly-cased signed selfie links and stores durable /uploads paths', () => {
    const token = jwt.sign(
      { kind: 'file', path: 'camp-ops/26-10-0001__KUMARGS.webp' },
      env.jwtAccessSecret,
      { expiresIn: '1h' },
    );
    const weird = `/Api/V1/Files/Signed?token=${encodeURIComponent(token)}`;
    assert.equal(relativeUploadPathFromSignedUrl(weird), 'camp-ops/26-10-0001__KUMARGS.webp');
    assert.equal(toDurableUploadUrl(weird), '/uploads/camp-ops/26-10-0001__KUMARGS.webp');
    assert.match(toSignedUploadUrl(weird), /^\/api\/v1\/files\/signed\?token=/);
  });

  it('re-mints a fresh signed URL from an expired signed token', () => {
    const expired = jwt.sign(
      { kind: 'file', path: 'contacts/stale-pan.jpg', iat: Math.floor(Date.now() / 1000) - 7200 },
      env.jwtAccessSecret,
      { expiresIn: '1s', noTimestamp: true }
    );
    const stale = `/api/v1/files/signed?token=${encodeURIComponent(expired)}`;
    assert.equal(relativeUploadPathFromSignedUrl(stale), 'contacts/stale-pan.jpg');
    const fresh = toSignedUploadUrl(stale);
    assert.match(fresh, /^\/api\/v1\/files\/signed\?token=/);
    assert.notEqual(fresh, stale);
    const token = decodeURIComponent(fresh.split('token=')[1]);
    const payload = jwt.verify(token, env.jwtAccessSecret);
    assert.equal(payload.path, 'contacts/stale-pan.jpg');
  });

  it('leaves non-upload URLs unchanged and clears unrecoverable signed junk', () => {
    assert.equal(toSignedUploadUrl('/api/v1/documents/1/download'), '/api/v1/documents/1/download');
    assert.equal(toSignedUploadUrl('/api/v1/files/signed?token=not-a-jwt'), '');
    assert.equal(toSignedUploadUrl(''), '');
  });

  it('signUploadFileUrl strips accidental uploads/ prefix', () => {
    const signed = signUploadFileUrl('uploads/contacts/a.pdf');
    const token = decodeURIComponent(signed.split('token=')[1]);
    const payload = jwt.verify(token, env.jwtAccessSecret);
    assert.equal(payload.path, 'contacts/a.pdf');
  });
});

describe('P1-01 secure file access', () => {
  const app = createApp();

  it('does not mint signed URLs from direct /uploads access', async () => {
    const res = await requestApp(app, 'GET', '/uploads/contacts/secret.pdf');
    assert.equal(res.status, 404);
    assert.equal(res.headers.location, undefined);
    assert.doesNotMatch(res.body, /files\/signed/);
  });

  it('rejects unauthenticated path-based /api/v1/files/* downloads', async () => {
    const res = await requestApp(app, 'GET', '/api/v1/files/contacts/secret.pdf');
    assert.ok([401, 403].includes(res.status), `expected 401/403 got ${res.status}`);
  });

  it('rejects invalid signed file tokens', async () => {
    const res = await requestApp(app, 'GET', '/api/v1/files/signed?token=not-a-jwt');
    assert.equal(res.status, 401);
  });
});
