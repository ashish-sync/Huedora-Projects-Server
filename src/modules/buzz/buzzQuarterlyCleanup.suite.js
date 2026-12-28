import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { absoluteUploadPath } from '../../storage/uploadKeys.js';
import { StoredFile } from '../files/storedFile.model.js';
import { BuzzComment, BuzzPost } from './buzz.model.js';
import { buzzCleanupCutoff, runBuzzQuarterlyCleanup } from './buzzQuarterlyCleanup.js';

export function runBuzzCleanupSuite({ connect } = {}) {
  if (connect) test.before(connect);

  test('cutoff is the start of the previous quarter, in IST', () => {
    const at = (iso) => buzzCleanupCutoff(new Date(iso));
    assert.equal(at('2026-12-31T18:30:00.000Z'), '2026-09-30T18:30:00.000Z'); // 1 Jan 00:00 IST
    assert.equal(at('2026-12-31T18:29:00.000Z'), '2026-06-30T18:30:00.000Z'); // still 31 Dec
    assert.equal(at('2027-04-01T06:00:00.000Z'), '2026-12-31T18:30:00.000Z');
    assert.equal(at('2027-08-15T06:00:00.000Z'), '2027-03-31T18:30:00.000Z');
    assert.equal(at('2027-10-01T06:00:00.000Z'), '2027-06-30T18:30:00.000Z');
  });

  test('erases old posts, comments and unused pictures, and keeps everything else', async () => {
    const tag = `cleanup-${Date.now()}`;
    const made = [];
    const picture = async (name, refCount, folder = 'buzz') => {
      const key = `${folder}/${tag}-${name}.png`;
      const abs = absoluteUploadPath(key);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, 'x');
      made.push(abs);
      await StoredFile.create({ objectKey: key, contentHash: key, status: 'ready', refCount });
      return key;
    };
    const post = (createdAt, keys = [], extra = {}) =>
      BuzzPost.create({ authorId: tag, body: tag, createdAt, attachments: keys.map((urlKey) => ({ urlKey })), ...extra });
    const file = (key) => StoredFile.findOne({ objectKey: key });
    try {
      const own = await picture('own', 1);
      const shared = await picture('shared', 2);
      const reused = await picture('reused', 1);
      const outside = await picture('outside', 1, 'finance');
      const old = await post('2026-09-30T18:29:59.000Z', [own, shared, reused, outside]);
      const hidden = await post('2026-08-01T00:00:00.000Z', [], { isDeleted: true });
      const recent = await post('2026-09-30T18:30:00.000Z', [reused]);
      const oldComment = await BuzzComment.create({ postId: String(old._id), authorId: tag, body: 'a' });
      const newComment = await BuzzComment.create({ postId: String(recent._id), authorId: tag, body: 'b' });

      const early = await runBuzzQuarterlyCleanup({ now: new Date('2026-12-31T18:29:00.000Z') });
      assert.equal(early.skipped, true);
      assert.ok(await BuzzPost.findById(old._id), 'nothing goes before 1 January');

      const now = new Date('2026-12-31T18:30:00.000Z');
      const done = await runBuzzQuarterlyCleanup({ now });
      assert.equal(done.failed, 0);
      assert.equal(await BuzzPost.findById(old._id), null);
      assert.equal(await BuzzPost.findById(hidden._id), null);
      assert.equal(await BuzzComment.findById(oldComment._id), null);
      assert.ok(await BuzzPost.findById(recent._id));
      assert.ok(await BuzzComment.findById(newComment._id));

      assert.equal(fs.existsSync(absoluteUploadPath(own)), false);
      assert.equal((await file(own)).isDeleted, true);
      assert.equal(fs.existsSync(absoluteUploadPath(shared)), true);
      assert.equal((await file(shared)).refCount, 1);
      assert.equal(fs.existsSync(absoluteUploadPath(reused)), true);
      assert.equal(fs.existsSync(absoluteUploadPath(outside)), true);

      assert.equal((await runBuzzQuarterlyCleanup({ now })).posts, 0, 'a second run finds nothing');
    } finally {
      for (const abs of made) fs.rmSync(abs, { force: true });
      for (const row of await BuzzPost.find({ authorId: tag })) await BuzzPost.deleteOne({ _id: row._id });
      for (const row of await BuzzComment.find({ authorId: tag })) await BuzzComment.deleteOne({ _id: row._id });
      for (const abs of made) {
        const key = `${path.basename(path.dirname(abs))}/${path.basename(abs)}`;
        await StoredFile.deleteOne({ objectKey: key });
      }
    }
  });
}
