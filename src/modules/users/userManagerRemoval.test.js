import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('taking a reporting manager off in Users is saved, and other edits keep the manager', async () => {
  process.env.MONGODB_URI = '';
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rm-removal-'));
  const { default: express } = await import('express');
  const { default: router } = await import('./user.routes.js');
  const { User } = await import('./user.model.js');
  const layer = router.stack.find((l) => l.route?.path === '/:id' && l.route.methods.patch);
  const handler = layer.route.stack.at(-1).handle;
  const manager = await User.create({ email: 'anita@tylo.test', fullName: 'Anita', systemRole: 'User', isActive: true });
  const user = await User.create({ email: 'ramesh@tylo.test', fullName: 'Ramesh', systemRole: 'User', isActive: true, reportingManagerId: manager._id });

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { _id: 'admin-1', email: 'admin@tylo.test', systemRole: 'Super Admin' };
    req.permissions = ['*'];
    next();
  });
  app.patch('/:id', handler);
  const server = app.listen(0);
  const patch = async (body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/${user._id}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.equal(res.status, 200);
    return (await User.findOne({ _id: user._id })).reportingManagerId;
  };
  try {
    assert.equal(String(await patch({ fullName: 'Ramesh K' })), String(manager._id));
    assert.equal(await patch({ reportingManagerId: '' }), null);
  } finally {
    server.close();
  }
});
