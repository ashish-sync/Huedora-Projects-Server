import { randomBytes } from 'crypto';
import { AppError } from '../../utils/helpers.js';
import { PERMISSIONS } from '../../config/constants.js';
import { durableUploadRelativePath, toSignedUploadUrl } from '../files/file.routes.js';
import { User } from '../users/user.model.js';
import { BuzzComment, BuzzPost } from './buzz.model.js';
import { normalizeBuzzMedia } from './buzzMedia.js';

const MAX_BODY = 2000;
const MAX_TITLE = 120;
const MAX_POLL_OPTIONS = 6;
const MIN_POLL_OPTIONS = 2;
const MAX_OPTION_TEXT = 80;
const MAX_COMMENT = 1000;
const MAX_IMAGES = 4;
const FEED_DEFAULT = 30;
const FEED_MAX = 50;
const IMAGE_MIME = /^image\/(jpeg|jpg|png|gif|webp)$/i;
/** Public display name for anonymous Buzz posts/polls. */
export const CHHUPA_RUSTAM_NAME = 'Chhupa Rustam';

function truthyFlag(value) {
  if (value === true || value === 1) return true;
  const raw = String(value ?? '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on';
}

function chhupaRustamAuthor(ownerId = '') {
  return {
    id: asId(ownerId),
    fullName: CHHUPA_RUSTAM_NAME,
    designation: '',
    isAnonymous: true,
  };
}

export function asId(value) {
  return String(value || '').trim();
}

function oid() {
  return randomBytes(6).toString('hex');
}

function isAdminUser(userOrPerms) {
  if (!userOrPerms) return false;
  if (userOrPerms.permissions?.has?.(PERMISSIONS.ALL) || userOrPerms.permissions?.has?.('*')) {
    return true;
  }
  const role = String(userOrPerms.systemRole || userOrPerms.role || '').toLowerCase();
  return role === 'super admin' || role === 'admin' || role === 'superadmin';
}

/** Platform Super Admin only — can take down any Buzz post/poll. */
export function isSuperAdminUser(userOrPerms) {
  if (!userOrPerms) return false;
  const role = String(userOrPerms.systemRole || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
  return role === 'super admin';
}

function assertCanManagePost(post, actorId, actor, { allowSuperAdmin = true } = {}) {
  const selfId = asId(actorId);
  const ownerId = asId(post.authorId);
  if (selfId && selfId === ownerId) return { asOwner: true, asSuperAdmin: false };
  if (allowSuperAdmin && isSuperAdminUser(actor)) return { asOwner: false, asSuperAdmin: true };
  throw new AppError('Not allowed to manage this post', 403, 'BUZZ_FORBIDDEN');
}

export function serializeAuthor(user) {
  if (!user) return null;
  return {
    id: asId(user._id || user.id),
    fullName: String(user.fullName || user.username || user.email || 'Colleague').trim(),
    designation: String(user.designation || '').trim(),
  };
}

async function loadAuthorMap(ids) {
  const unique = [...new Set((ids || []).map(asId).filter(Boolean))];
  if (!unique.length) return new Map();
  const rows = await User.find({
    _id: { $in: unique },
    isDeleted: { $ne: true },
  }).select('fullName email username designation');
  const map = new Map();
  for (const row of rows) map.set(asId(row._id), serializeAuthor(row));
  return map;
}

function normalizePollOptions(options) {
  if (!Array.isArray(options)) return [];
  return options
    .map((row) => ({
      id: asId(row?.id) || oid(),
      text: String(row?.text || '').trim().slice(0, MAX_OPTION_TEXT),
    }))
    .filter((row) => row.text)
    .slice(0, MAX_POLL_OPTIONS);
}

export function normalizeAttachments(attachments) {
  if (!Array.isArray(attachments)) return [];
  return attachments
    .map((row) => {
      const mimeType = String(row?.mimeType || row?.mimetype || '').trim();
      if (mimeType && !IMAGE_MIME.test(mimeType)) return null;
      const rawUrl = String(row?.url || '').trim();
      const durableSource = String(row?.urlKey || row?.path || rawUrl || '').trim();
      const urlKey = durableUploadRelativePath(durableSource) || durableSource;
      return {
        fileId: asId(row?.fileId || row?.id) || oid(),
        fileName: String(row?.fileName || row?.originalName || 'image').trim() || 'image',
        mimeType: mimeType || 'image/jpeg',
        size: Math.max(0, Number(row?.size) || 0),
        urlKey,
        path: urlKey ? `/uploads/${urlKey.replace(/^\/+/, '').replace(/^uploads\/+/i, '')}` : '',
        url: urlKey
          ? toSignedUploadUrl(urlKey)
          : rawUrl,
      };
    })
    .filter((row) => row && (row.urlKey || row.url))
    .slice(0, MAX_IMAGES);
}

/** Media from a request: missing/null = none; anything unusable is refused, not silently dropped. */
function mediaFromPayload(value) {
  if (value == null) return null;
  const media = normalizeBuzzMedia(value);
  if (!media) throw new AppError('That sticker or GIF cannot be used', 400, 'BUZZ_BAD_MEDIA');
  return media;
}

function parseClosesAt(value) {
  if (value == null || value === '') return null;
  const raw = String(value).trim();
  if (!raw) return null;
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) {
    throw new AppError('Invalid poll close date/time', 400, 'BUZZ_BAD_CLOSES_AT');
  }
  return new Date(ms).toISOString();
}

function isPollClosed(post, nowMs = Date.now()) {
  const closesAt = post?.pollClosesAt ? Date.parse(String(post.pollClosesAt)) : NaN;
  return Number.isFinite(closesAt) && nowMs >= closesAt;
}

function pollResults(post, viewerId, authorMap = null) {
  const options = Array.isArray(post.pollOptions) ? post.pollOptions : [];
  const votes = Array.isArray(post.pollVotes) ? post.pollVotes : [];
  const allowMultiple = post.pollAllowMultiple === true;
  const closesAt = post.pollClosesAt || null;
  const closed = isPollClosed(post);
  const voterIds = [...new Set(votes.map((v) => asId(v.userId)).filter(Boolean))];
  const voterCount = voterIds.length;
  const myOptionIds = [
    ...new Set(
      votes.filter((v) => asId(v.userId) === viewerId).map((v) => asId(v.optionId)).filter(Boolean),
    ),
  ];
  // Percent = share of voters who chose the option (multi can sum > 100%).
  const denom = voterCount || 0;
  const personFor = (userId) => {
    const id = asId(userId);
    if (!id) return null;
    return authorMap?.get(id) || fallbackPerson(id);
  };
  return {
    allowMultiple,
    closesAt,
    isClosed: closed,
    options: options.map((opt) => {
      const optionId = asId(opt.id);
      const optionVotes = votes.filter((v) => asId(v.optionId) === optionId);
      const seen = new Set();
      const voters = [];
      for (const vote of optionVotes) {
        const uid = asId(vote.userId);
        if (!uid || seen.has(uid)) continue;
        seen.add(uid);
        const person = personFor(uid);
        if (person) voters.push(person);
      }
      return {
        id: optionId,
        text: String(opt.text || ''),
        votes: optionVotes.length,
        percent: denom ? Math.round((optionVotes.length / denom) * 100) : 0,
        voters,
      };
    }),
    totalVotes: votes.length,
    voterCount,
    myOptionIds,
    myOptionId: myOptionIds[0] || null,
  };
}

function fallbackPerson(id) {
  return { id: asId(id), fullName: 'Colleague', designation: '' };
}

export function serializePost(post, {
  author = null,
  viewerId = '',
  likers = null,
  authorMap = null,
  recentComments = [],
} = {}) {
  if (!post) return null;
  const likedIds = Array.isArray(post.likedBy) ? post.likedBy.map(asId).filter(Boolean) : [];
  const viewedBy = Array.isArray(post.viewedBy) ? post.viewedBy.map(asId).filter(Boolean) : [];
  const type = String(post.type || 'post');
  const likedByPeople = Array.isArray(likers)
    ? likers.filter(Boolean)
    : likedIds.map((id) => authorMap?.get(id) || fallbackPerson(id));
  const ownerId = asId(post.authorId);
  const viewer = asId(viewerId);
  const isMine = Boolean(viewer && ownerId && viewer === ownerId);
  // Announcements stay attributed; only posts/polls can be Chhupa Rustam.
  const isAnonymous = post.isAnonymous === true && (type === 'post' || type === 'poll');
  const resolvedAuthor = isAnonymous
    ? chhupaRustamAuthor(isMine ? ownerId : '')
    : (author || (ownerId ? (authorMap?.get(ownerId) || { id: ownerId, fullName: 'Colleague', designation: '' }) : null));
  const base = {
    id: asId(post._id),
    type,
    title: String(post.title || '').trim(),
    body: String(post.body || ''),
    author: resolvedAuthor,
    isAnonymous,
    isMine,
    attachments: normalizeAttachments(post.attachments),
    media: normalizeBuzzMedia(post.media),
    likeCount: likedIds.length,
    likedByMe: Boolean(viewer && likedIds.includes(viewer)),
    likedBy: likedByPeople,
    commentCount: Math.max(0, Number(post.commentCount) || 0),
    viewCount: viewedBy.length,
    createdAt: post.createdAt || null,
    updatedAt: post.updatedAt || null,
    recentComments: Array.isArray(recentComments) ? recentComments : [],
  };
  if (type === 'poll') {
    base.poll = pollResults(post, viewerId, authorMap);
  }
  return base;
}

function collectPollVoterIds(post) {
  if (String(post?.type || '') !== 'poll') return [];
  return (Array.isArray(post.pollVotes) ? post.pollVotes : [])
    .map((vote) => asId(vote.userId))
    .filter(Boolean);
}

async function serializePostDetailed(post, viewerId) {
  const likedIds = Array.isArray(post.likedBy) ? post.likedBy.map(asId).filter(Boolean) : [];
  const voterIds = collectPollVoterIds(post);
  const authorMap = await loadAuthorMap([post.authorId, ...likedIds, ...voterIds]);
  const likers = likedIds.map((id) => authorMap.get(id) || fallbackPerson(id));
  return serializePost(post, {
    author: authorMap.get(asId(post.authorId)),
    viewerId: asId(viewerId),
    likers,
    authorMap,
  });
}

export function serializeComment(comment, { author = null } = {}) {
  if (!comment) return null;
  return {
    id: asId(comment._id),
    postId: asId(comment.postId),
    body: String(comment.body || ''),
    author: author || (comment.authorId
      ? { id: asId(comment.authorId), fullName: 'Colleague', designation: '' }
      : null),
    createdAt: comment.createdAt || null,
  };
}

async function listRecentCommentsForPostIds(postIds = [], perPostLimit = 2) {
  const ids = [...new Set((postIds || []).map(asId).filter(Boolean))];
  if (!ids.length || perPostLimit <= 0) return new Map();
  const rows = await BuzzComment.find({
    postId: { $in: ids },
    isDeleted: { $ne: true },
  }).sort({ createdAt: -1 });
  const byPost = new Map();
  for (const row of rows) {
    const postId = asId(row.postId);
    if (!postId) continue;
    const bucket = byPost.get(postId) || [];
    if (bucket.length >= perPostLimit) continue;
    bucket.push(row);
    byPost.set(postId, bucket);
  }
  return byPost;
}

async function getActivePost(postId) {
  const post = await BuzzPost.findById(asId(postId));
  if (!post || post.isDeleted === true) {
    throw new AppError('Post not found', 404, 'BUZZ_NOT_FOUND');
  }
  return post;
}

export async function listFeed(viewerId, { page = 1, limit = FEED_DEFAULT } = {}) {
  const selfId = asId(viewerId);
  const pageNum = Math.max(1, Number(page) || 1);
  const pageSize = Math.min(FEED_MAX, Math.max(1, Number(limit) || FEED_DEFAULT));
  const filter = { isDeleted: { $ne: true } };

  const [rows, total] = await Promise.all([
    BuzzPost.find(filter)
      .sort({ createdAt: -1 })
      .skip((pageNum - 1) * pageSize)
      .limit(pageSize),
    BuzzPost.countDocuments(filter),
  ]);
  const recentCommentsByPost = await listRecentCommentsForPostIds(rows.map((row) => row._id), 2);

  const peopleIds = [];
  for (const row of rows) {
    peopleIds.push(row.authorId);
    for (const likedId of Array.isArray(row.likedBy) ? row.likedBy : []) peopleIds.push(likedId);
    for (const voterId of collectPollVoterIds(row)) peopleIds.push(voterId);
    const recentComments = recentCommentsByPost.get(asId(row._id)) || [];
    for (const comment of recentComments) peopleIds.push(comment.authorId);
  }
  const authorMap = await loadAuthorMap(peopleIds);
  const data = rows.map((row) => {
    const likedIds = Array.isArray(row.likedBy) ? row.likedBy.map(asId).filter(Boolean) : [];
    const recentComments = (recentCommentsByPost.get(asId(row._id)) || [])
      .slice()
      .reverse()
      .map((comment) =>
        serializeComment(comment, { author: authorMap.get(asId(comment.authorId)) }),
      );
    return serializePost(row, {
      author: authorMap.get(asId(row.authorId)),
      viewerId: selfId,
      likers: likedIds.map((id) => authorMap.get(id) || fallbackPerson(id)),
      authorMap,
      recentComments,
    });
  });
  return { data, total, page: pageNum, limit: pageSize };
}

export async function createPost(authorId, payload = {}, actor = null) {
  const selfId = asId(authorId);
  if (!selfId) throw new AppError('Author required', 400, 'BUZZ_AUTHOR_REQUIRED');

  let type = String(payload.type || 'post').trim().toLowerCase();
  if (!['post', 'poll', 'announcement'].includes(type)) {
    throw new AppError('Invalid post type', 400, 'BUZZ_BAD_TYPE');
  }
  if (type === 'announcement' && !isAdminUser(actor)) {
    throw new AppError('Only admins can publish announcements', 403, 'BUZZ_ANNOUNCEMENT_FORBIDDEN');
  }

  const body = String(payload.body || '').trim().slice(0, MAX_BODY);
  const title = String(payload.title || '').trim().slice(0, MAX_TITLE);
  const wantsAnonymous = truthyFlag(
    payload.isAnonymous ?? payload.anonymous ?? payload.chhupaRustam,
  );
  // Chhupa Rustam is only for posts and polls (not company announcements).
  const isAnonymous = wantsAnonymous && (type === 'post' || type === 'poll');
  const media = mediaFromPayload(payload.media);

  if (type === 'poll') {
    const pollOptions = normalizePollOptions(payload.pollOptions || payload.options);
    if (pollOptions.length < MIN_POLL_OPTIONS) {
      throw new AppError(`Polls need at least ${MIN_POLL_OPTIONS} options`, 400, 'BUZZ_POLL_OPTIONS');
    }
    if (!body && !title) {
      throw new AppError('Poll question is required', 400, 'BUZZ_POLL_QUESTION');
    }
    const modeRaw = String(payload.pollMode || payload.selectionMode || 'single').trim().toLowerCase();
    const pollAllowMultiple = modeRaw === 'multiple' || modeRaw === 'multi' || payload.pollAllowMultiple === true;
    const pollClosesAt = parseClosesAt(payload.pollClosesAt || payload.closesAt);
    if (!pollClosesAt) {
      throw new AppError('Poll close date and time are required', 400, 'BUZZ_CLOSES_AT_REQUIRED');
    }
    if (Date.parse(pollClosesAt) <= Date.now()) {
      throw new AppError('Poll must close in the future', 400, 'BUZZ_CLOSES_AT_PAST');
    }
    const post = await BuzzPost.create({
      authorId: selfId,
      type: 'poll',
      title: title || body.slice(0, MAX_TITLE),
      body: body || title,
      pollOptions,
      pollVotes: [],
      pollAllowMultiple,
      pollClosesAt,
      attachments: [],
      media,
      isAnonymous,
      likedBy: [],
      viewedBy: [],
      commentCount: 0,
      isDeleted: false,
    });
    const authorMap = await loadAuthorMap([selfId]);
    return serializePost(post, { author: authorMap.get(selfId), viewerId: selfId });
  }

  const attachments = normalizeAttachments(payload.attachments);
  if (!body && !attachments.length && !media) {
    throw new AppError('Post content, an image, a sticker or a GIF is required', 400, 'BUZZ_BODY_REQUIRED');
  }

  const post = await BuzzPost.create({
    authorId: selfId,
    type,
    title: type === 'announcement' ? title : '',
    body,
    pollOptions: [],
    pollVotes: [],
    pollAllowMultiple: false,
    pollClosesAt: null,
    attachments,
    media,
    isAnonymous: type === 'announcement' ? false : isAnonymous,
    likedBy: [],
    viewedBy: [],
    commentCount: 0,
    isDeleted: false,
  });
  const authorMap = await loadAuthorMap([selfId]);
  return serializePost(post, { author: authorMap.get(selfId), viewerId: selfId });
}

export async function getPost(postId, viewerId, { recordView = false } = {}) {
  const selfId = asId(viewerId);
  let post = await getActivePost(postId);

  if (recordView && selfId) {
    const viewedBy = Array.isArray(post.viewedBy) ? post.viewedBy.map(asId) : [];
    if (!viewedBy.includes(selfId)) {
      viewedBy.push(selfId);
      post.viewedBy = viewedBy;
      await post.save();
    }
  }

  return serializePostDetailed(post, selfId);
}

export async function toggleLike(postId, userId) {
  const selfId = asId(userId);
  const post = await getActivePost(postId);
  const likedBy = Array.isArray(post.likedBy) ? post.likedBy.map(asId).filter(Boolean) : [];
  const idx = likedBy.indexOf(selfId);
  if (idx >= 0) likedBy.splice(idx, 1);
  else likedBy.push(selfId);
  post.likedBy = likedBy;
  // Empty arrays are blank-preserved on upsert unless clearKeys is set.
  await post.save(likedBy.length ? undefined : { clearKeys: ['likedBy'] });
  return serializePostDetailed(post, selfId);
}

export async function votePoll(postId, userId, choice = {}) {
  const selfId = asId(userId);
  const post = await getActivePost(postId);
  if (String(post.type) !== 'poll') {
    throw new AppError('Not a poll', 400, 'BUZZ_NOT_POLL');
  }
  if (isPollClosed(post)) {
    throw new AppError('This poll has closed', 400, 'BUZZ_POLL_CLOSED');
  }

  const allowMultiple = post.pollAllowMultiple === true;
  const optionCatalog = Array.isArray(post.pollOptions) ? post.pollOptions : [];
  const validIds = new Set(optionCatalog.map((opt) => asId(opt.id)).filter(Boolean));

  let optionIds = [];
  if (Array.isArray(choice?.optionIds)) {
    optionIds = [...new Set(choice.optionIds.map(asId).filter(Boolean))];
  } else {
    const single = asId(choice?.optionId ?? choice);
    if (single) optionIds = [single];
  }

  if (!optionIds.length) {
    throw new AppError('Select at least one option', 400, 'BUZZ_VOTE_REQUIRED');
  }
  if (!allowMultiple && optionIds.length > 1) {
    optionIds = optionIds.slice(0, 1);
  }
  if (optionIds.some((id) => !validIds.has(id))) {
    throw new AppError('Invalid poll option', 400, 'BUZZ_BAD_OPTION');
  }

  let votes = Array.isArray(post.pollVotes) ? [...post.pollVotes] : [];
  votes = votes.filter((v) => asId(v.userId) !== selfId);
  for (const optionId of optionIds) {
    votes.push({ optionId, userId: selfId });
  }
  post.pollVotes = votes;
  await post.save(votes.length ? undefined : { clearKeys: ['pollVotes'] });
  return serializePostDetailed(post, selfId);
}

export async function listComments(postId, viewerId) {
  await getActivePost(postId);
  const rows = await BuzzComment.find({
    postId: asId(postId),
    isDeleted: { $ne: true },
  }).sort({ createdAt: 1 });
  const authorMap = await loadAuthorMap(rows.map((row) => row.authorId));
  return rows.map((row) =>
    serializeComment(row, { author: authorMap.get(asId(row.authorId)) }),
  );
}

export async function addComment(postId, authorId, bodyText) {
  const selfId = asId(authorId);
  const body = String(bodyText || '').trim().slice(0, MAX_COMMENT);
  if (!body) throw new AppError('Comment is required', 400, 'BUZZ_COMMENT_REQUIRED');

  const post = await getActivePost(postId);
  const comment = await BuzzComment.create({
    postId: asId(post._id),
    authorId: selfId,
    body,
    isDeleted: false,
  });
  post.commentCount = Math.max(0, Number(post.commentCount) || 0) + 1;
  await post.save();

  const authorMap = await loadAuthorMap([selfId]);
  return {
    comment: serializeComment(comment, { author: authorMap.get(selfId) }),
    post: await serializePostDetailed(post, selfId),
  };
}

export async function updatePost(postId, actorId, payload = {}, actor = null) {
  const post = await getActivePost(postId);
  const access = assertCanManagePost(post, actorId, actor, { allowSuperAdmin: false });
  if (!access.asOwner) {
    throw new AppError('Only the author can edit this post', 403, 'BUZZ_EDIT_FORBIDDEN');
  }

  const type = String(post.type || 'post');
  if (type === 'poll') {
    throw new AppError('Polls cannot be edited after creation', 403, 'BUZZ_POLL_EDIT_FORBIDDEN');
  }

  const body = Object.prototype.hasOwnProperty.call(payload, 'body')
    ? String(payload.body || '').trim().slice(0, MAX_BODY)
    : String(post.body || '');
  const title = Object.prototype.hasOwnProperty.call(payload, 'title')
    ? String(payload.title || '').trim().slice(0, MAX_TITLE)
    : String(post.title || '');

  const attachments = Object.prototype.hasOwnProperty.call(payload, 'attachments')
    ? normalizeAttachments(payload.attachments)
    : normalizeAttachments(post.attachments);
  const media = Object.prototype.hasOwnProperty.call(payload, 'media')
    ? mediaFromPayload(payload.media)
    : normalizeBuzzMedia(post.media);
  if (!body && !attachments.length && !media) {
    throw new AppError('Post content, an image, a sticker or a GIF is required', 400, 'BUZZ_BODY_REQUIRED');
  }
  post.body = body;
  if (type === 'announcement') post.title = title;
  post.attachments = attachments;
  post.media = media;
  const clearKeys = [];
  if (!attachments.length) clearKeys.push('attachments');
  if (!media) clearKeys.push('media');
  // Body can now be emptied when a sticker/GIF or image remains.
  if (!body) clearKeys.push('body');
  await post.save(clearKeys.length ? { clearKeys } : undefined);
  const authorMap = await loadAuthorMap([post.authorId]);
  return serializePost(post, { author: authorMap.get(asId(post.authorId)), viewerId: asId(actorId) });
}

export async function deletePost(postId, actorId, actor = null, { req = null, deletionReason: providedReason = null } = {}) {
  const post = await getActivePost(postId);
  assertCanManagePost(post, actorId, actor, { allowSuperAdmin: true });
  const before = post.toObject ? post.toObject() : { ...post };
  const { commitUserSoftDeletion, requireDeletionReason } = await import(
    '../deletion/deletionRemark.js'
  );
  const deletionReason =
    providedReason || (req ? requireDeletionReason(req) : null);
  if (!deletionReason) {
    throw new AppError('Deletion remark is required', 400, 'DELETION_REASON_REQUIRED');
  }
  await commitUserSoftDeletion({
    req: req || { user: { _id: actorId }, body: { deletionReason } },
    collection: 'buzz_posts',
    doc: post,
    before,
    module: 'buzz',
    entityType: 'BuzzPost',
    action: 'BUZZ.POST.DELETE',
    deletionReason,
  });
  return { id: asId(post._id), deleted: true };
}
