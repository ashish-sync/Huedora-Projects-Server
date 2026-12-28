/**
 * Buzz Box quarterly clean-up. On 1 Jan, 1 Apr, 1 Jul and 1 Oct (IST), posts from before the
 * previous quarter are erased for good, with their comments and uploaded pictures.
 * Example: on 1 January, everything posted before 1 October goes.
 */
import { isObjectStoreEnabled } from '../../storage/objectStore.js';
import { deleteLocalUpload } from '../../storage/persistUpload.js';
import { toUploadObjectKey } from '../../storage/uploadKeys.js';
import { readFields } from '../../store/readFields.js';
import { writeAudit } from '../../utils/audit.js';
import { istDateTimeParts } from '../campOps/istTime.js';
import { StoredFile } from '../files/storedFile.model.js';
import { BuzzComment, BuzzPost } from './buzz.model.js';

/** The rule starts with the first quarter of 2027, so publishing it deletes nothing. */
export const FIRST_CLEANUP_AT = '2026-12-31T18:30:00.000Z';
const CHECK_EVERY_MS = 60 * 60 * 1000;
const IST_OFFSET_MS = 330 * 60 * 1000;

/** Start of the previous quarter in IST: posts created before this moment are erased. */
export function buzzCleanupCutoff(now = new Date()) {
  const { year, month } = istDateTimeParts(now);
  const thisQuarterMonth = Math.floor((month - 1) / 3) * 3;
  return new Date(Date.UTC(year, thisQuarterMonth - 3, 1) - IST_OFFSET_MS).toISOString();
}

/** Test and Live can share one file storage, so only Live removes pictures from it. */
const mayDeletePictures = () => !isObjectStoreEnabled() || process.env.NODE_ENV === 'production';

const pictureKeys = (post) =>
  (Array.isArray(post.attachments) ? post.attachments : [])
    .map((a) => toUploadObjectKey(a?.urlKey || a?.path || ''))
    // The key comes from the browser: never touch a file outside Buzz Box's own folder.
    .filter((key) => key.startsWith('buzz/') && !key.includes('..'));

async function deletePicture(key) {
  const file = await StoredFile.findOne({ objectKey: key, isDeleted: false });
  // Last use: retire the record first, or the same picture uploaded again would point to a missing file.
  if (file && !(Number(file.refCount) > 1)) {
    file.isDeleted = true;
    await file.save();
  }
  // Used elsewhere too: this only lowers its use count.
  await deleteLocalUpload(key);
}

let running = false;

export async function runBuzzQuarterlyCleanup({ now = new Date() } = {}) {
  const result = { posts: 0, comments: 0, pictures: 0, failed: 0 };
  if (running || now.toISOString() < FIRST_CLEANUP_AT) return { ...result, skipped: true };
  running = true;
  try {
    const cutoff = buzzCleanupCutoff(now);
    const old = await readFields(BuzzPost, { createdAt: { $lt: cutoff } }, '_id attachments');
    if (!old.length) return result;
    const kept = await readFields(BuzzPost, { createdAt: { $gte: cutoff } }, '_id attachments');
    const stillShown = new Set(kept.flatMap(pictureKeys));

    for (const post of old) {
      try {
        const comments = await readFields(BuzzComment, { postId: String(post._id) }, '_id');
        for (const comment of comments) {
          await BuzzComment.deleteOne({ _id: comment._id });
          result.comments += 1;
        }
        await BuzzPost.deleteOne({ _id: post._id });
        result.posts += 1;
        if (!mayDeletePictures()) continue;
        for (const key of pictureKeys(post)) {
          if (stillShown.has(key)) continue;
          await deletePicture(key);
          result.pictures += 1;
        }
      } catch (err) {
        result.failed += 1;
        console.error('[buzz] one old post could not be fully removed:', err?.message || err);
      }
    }
    await writeAudit({
      actorType: 'SYSTEM',
      actorEmail: 'system@tylo.one',
      action: 'BUZZ.QUARTERLY_CLEANUP',
      entityType: 'BuzzPost',
      after: { cutoff, ...result },
      message: `Buzz Box quarterly clean-up: ${result.posts} old posts removed`,
      module: 'buzz',
      source: 'Automation',
    });
    return result;
  } finally {
    running = false;
  }
}

export function startBuzzQuarterlyCleanup() {
  const run = () =>
    runBuzzQuarterlyCleanup()
      .then((r) => {
        if (r.posts || r.failed) {
          console.warn(`[buzz] quarterly clean-up: posts=${r.posts} comments=${r.comments} pictures=${r.pictures} failed=${r.failed}`);
        }
      })
      .catch((err) => console.error('[buzz] quarterly clean-up failed:', err?.message || err));
  setTimeout(run, 60_000).unref?.();
  setInterval(run, CHECK_EVERY_MS).unref?.();
}
