import assert from 'node:assert/strict';
import test from 'node:test';
import financeCommercialRouter from './financeCommercial.routes.js';

test('a document can only be issued by approving it: no separate issue route', () => {
  const posts = financeCommercialRouter.stack
    .filter((layer) => layer.route?.methods?.post)
    .map((layer) => layer.route.path);
  assert.ok(posts.includes('/commercial-documents/:id/approve'));
  assert.deepEqual(posts.filter((path) => path.endsWith('/issue')), []);
});
