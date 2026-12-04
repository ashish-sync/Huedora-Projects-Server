import test from 'node:test';
import assert from 'node:assert/strict';
import { signUploadFileUrl } from '../files/file.routes.js';
import { User } from '../users/user.model.js';
import { BuzzComment, BuzzPost } from './buzz.model.js';
import {
  addComment,
  createPost,
  deletePost,
  getPost,
  listComments,
  listFeed,
  normalizeAttachments,
  toggleLike,
  updatePost,
  votePoll,
} from './buzz.service.js';

async function seedUser(suffix) {
  return User.create({
    email: `buzz.${suffix}@tylo.test`,
    username: `buzz_${suffix}`,
    fullName: `Buzz User ${suffix}`,
    designation: 'Operations',
    isActive: true,
    isDeleted: false,
    passwordHash: 'x',
  });
}

test('buzz Chhupa Rustam: anonymous post hides author identity', async () => {
  const stamp = Date.now();
  const alice = await seedUser(`cr_${stamp}`);
  const bob = await seedUser(`crb_${stamp}`);
  const aliceId = String(alice._id);
  const bobId = String(bob._id);

  try {
    const post = await createPost(aliceId, {
      type: 'post',
      body: 'Secret tip',
      isAnonymous: true,
    });
    assert.equal(post.isAnonymous, true);
    assert.equal(post.isMine, true);
    assert.equal(post.author?.fullName, 'Chhupa Rustam');
    assert.equal(post.author?.id, aliceId);

    const asBob = await getPost(post.id, bobId);
    assert.equal(asBob.isAnonymous, true);
    assert.equal(asBob.isMine, false);
    assert.equal(asBob.author?.fullName, 'Chhupa Rustam');
    assert.equal(asBob.author?.id || '', '');
  } finally {
    const posts = await BuzzPost.find({ authorId: { $in: [aliceId, bobId] } });
    for (const row of posts) {
      row.isDeleted = true;
      await row.save();
    }
  }
});

test('buzz feed: create post, like, comment, view', async () => {
  const stamp = Date.now();
  const alice = await seedUser(`a_${stamp}`);
  const bob = await seedUser(`b_${stamp}`);
  const aliceId = String(alice._id);
  const bobId = String(bob._id);

  try {
    const post = await createPost(aliceId, { type: 'post', body: 'Hello Buzz' });
    assert.equal(post.body, 'Hello Buzz');
    assert.equal(post.type, 'post');
    assert.equal(post.author?.id, aliceId);
    assert.equal(post.likeCount, 0);

    const liked = await toggleLike(post.id, bobId);
    assert.equal(liked.likeCount, 1);
    assert.equal(liked.likedByMe, true);
    assert.equal(liked.likedBy?.length, 1);
    assert.equal(liked.likedBy[0]?.id, bobId);
    assert.ok(String(liked.likedBy[0]?.fullName || '').trim());

    const unliked = await toggleLike(post.id, bobId);
    assert.equal(unliked.likeCount, 0);
    assert.equal(unliked.likedByMe, false);
    assert.equal(unliked.likedBy?.length || 0, 0);

    const { comment, post: afterComment } = await addComment(post.id, bobId, 'Nice update');
    assert.equal(comment.body, 'Nice update');
    assert.equal(afterComment.commentCount, 1);

    const comments = await listComments(post.id, aliceId);
    assert.equal(comments.length, 1);

    const viewed = await getPost(post.id, bobId, { recordView: true });
    assert.equal(viewed.viewCount, 1);
    const viewedAgain = await getPost(post.id, bobId, { recordView: true });
    assert.equal(viewedAgain.viewCount, 1);

    const feed = await listFeed(bobId, { page: 1, limit: 20 });
    assert.ok(feed.data.some((row) => row.id === post.id));
  } finally {
    const posts = await BuzzPost.find({ authorId: { $in: [aliceId, bobId] } });
    for (const row of posts) {
      const comments = await BuzzComment.find({ postId: row._id });
      for (const c of comments) await BuzzComment.deleteOne({ _id: c._id });
      await BuzzPost.deleteOne({ _id: row._id });
    }
    await User.deleteOne({ _id: aliceId });
    await User.deleteOne({ _id: bobId });
  }
});

test('buzz poll: create, vote, results', async () => {
  const stamp = Date.now();
  const alice = await seedUser(`poll_a_${stamp}`);
  const bob = await seedUser(`poll_b_${stamp}`);
  const aliceId = String(alice._id);
  const bobId = String(bob._id);
  const closesAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();

  try {
    const poll = await createPost(aliceId, {
      type: 'poll',
      body: 'Team lunch?',
      pollMode: 'single',
      pollClosesAt: closesAt,
      pollOptions: [{ text: 'Pizza' }, { text: 'Salad' }, { text: 'Biryani' }],
    });
    assert.equal(poll.type, 'poll');
    assert.equal(poll.poll.options.length, 3);
    assert.equal(poll.poll.allowMultiple, false);
    assert.equal(poll.poll.closesAt, closesAt);
    assert.equal(poll.poll.isClosed, false);
    assert.equal(poll.poll.totalVotes, 0);

    const firstOpt = poll.poll.options[0].id;
    const voted = await votePoll(poll.id, bobId, { optionId: firstOpt });
    assert.equal(voted.poll.voterCount, 1);
    assert.equal(voted.poll.myOptionId, firstOpt);
    assert.equal(voted.poll.options[0].votes, 1);
    assert.equal(voted.poll.options[0].voters?.length, 1);
    assert.equal(voted.poll.options[0].voters[0].id, bobId);

    const switched = await votePoll(poll.id, bobId, { optionId: poll.poll.options[1].id });
    assert.equal(switched.poll.voterCount, 1);
    assert.equal(switched.poll.myOptionId, poll.poll.options[1].id);
    assert.equal(switched.poll.options[0].voters?.length, 0);
    assert.equal(switched.poll.options[1].voters?.[0]?.id, bobId);
  } finally {
    const posts = await BuzzPost.find({ authorId: { $in: [aliceId, bobId] } });
    for (const row of posts) await BuzzPost.deleteOne({ _id: row._id });
    await User.deleteOne({ _id: aliceId });
    await User.deleteOne({ _id: bobId });
  }
});

test('buzz poll: multiple select and closed voting', async () => {
  const stamp = Date.now();
  const alice = await seedUser(`poll_m_${stamp}`);
  const bob = await seedUser(`poll_m_b_${stamp}`);
  const aliceId = String(alice._id);
  const bobId = String(bob._id);
  const closesAt = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();

  try {
    const poll = await createPost(aliceId, {
      type: 'poll',
      body: 'Pick snacks',
      pollMode: 'multiple',
      pollClosesAt: closesAt,
      pollOptions: [{ text: 'Chips' }, { text: 'Cookies' }, { text: 'Fruit' }],
    });
    assert.equal(poll.poll.allowMultiple, true);

    const ids = poll.poll.options.map((o) => o.id);
    const voted = await votePoll(poll.id, bobId, { optionIds: [ids[0], ids[2]] });
    assert.equal(voted.poll.voterCount, 1);
    assert.deepEqual(voted.poll.myOptionIds.sort(), [ids[0], ids[2]].sort());
    assert.equal(voted.poll.options[0].votes, 1);
    assert.equal(voted.poll.options[1].votes, 0);
    assert.equal(voted.poll.options[2].votes, 1);

    await assert.rejects(
      () => createPost(aliceId, {
        type: 'poll',
        body: 'Past close',
        pollClosesAt: new Date(Date.now() - 60_000).toISOString(),
        pollOptions: [{ text: 'A' }, { text: 'B' }],
      }),
      (err) => err?.code === 'BUZZ_CLOSES_AT_PAST' || err?.status === 400,
    );

    const closedPoll = await BuzzPost.create({
      authorId: aliceId,
      type: 'poll',
      body: 'Closed already',
      title: 'Closed already',
      pollOptions: [
        { id: 'o1', text: 'Yes' },
        { id: 'o2', text: 'No' },
      ],
      pollVotes: [],
      pollAllowMultiple: false,
      pollClosesAt: new Date(Date.now() - 1000).toISOString(),
      likedBy: [],
      viewedBy: [],
      commentCount: 0,
      isDeleted: false,
    });
    await assert.rejects(
      () => votePoll(String(closedPoll._id), bobId, { optionId: 'o1' }),
      (err) => err?.code === 'BUZZ_POLL_CLOSED' || err?.status === 400,
    );
  } finally {
    const posts = await BuzzPost.find({ authorId: { $in: [aliceId, bobId] } });
    for (const row of posts) await BuzzPost.deleteOne({ _id: row._id });
    await User.deleteOne({ _id: aliceId });
    await User.deleteOne({ _id: bobId });
  }
});

test('buzz announcement requires admin', async () => {
  const stamp = Date.now();
  const alice = await seedUser(`ann_${stamp}`);
  const aliceId = String(alice._id);

  try {
    await assert.rejects(
      () => createPost(aliceId, { type: 'announcement', body: 'Company update', title: 'Notice' }, null),
      (err) => err?.code === 'BUZZ_ANNOUNCEMENT_FORBIDDEN' || err?.status === 403,
    );

    const post = await createPost(
      aliceId,
      { type: 'announcement', body: 'Company update', title: 'Notice' },
      { permissions: new Set(['*']), systemRole: 'Super Admin' },
    );
    assert.equal(post.type, 'announcement');
    assert.equal(post.title, 'Notice');
  } finally {
    const posts = await BuzzPost.find({ authorId: aliceId });
    for (const row of posts) await BuzzPost.deleteOne({ _id: row._id });
    await User.deleteOne({ _id: aliceId });
  }
});

test('buzz author can edit and delete; Super Admin can take down', async () => {
  const stamp = Date.now();
  const alice = await seedUser(`edit_a_${stamp}`);
  const bob = await seedUser(`edit_b_${stamp}`);
  const aliceId = String(alice._id);
  const bobId = String(bob._id);
  const closesAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();

  try {
    const post = await createPost(aliceId, { type: 'post', body: 'Draft update' });
    const edited = await updatePost(post.id, aliceId, { body: 'Published update' }, { systemRole: 'User' });
    assert.equal(edited.body, 'Published update');

    await assert.rejects(
      () => updatePost(post.id, bobId, { body: 'Hijack' }, { systemRole: 'User' }),
      (err) => err?.code === 'BUZZ_FORBIDDEN' || err?.status === 403,
    );
    await assert.rejects(
      () => updatePost(post.id, bobId, { body: 'Hijack' }, { systemRole: 'Super Admin' }),
      (err) => err?.code === 'BUZZ_EDIT_FORBIDDEN' || err?.code === 'BUZZ_FORBIDDEN' || err?.status === 403,
    );

    const removed = await deletePost(post.id, aliceId, { systemRole: 'User' }, {
      deletionReason: 'Author removing post',
    });
    assert.equal(removed.deleted, true);

    const poll = await createPost(aliceId, {
      type: 'poll',
      body: 'Snack?',
      pollMode: 'single',
      pollClosesAt: closesAt,
      pollOptions: [{ text: 'Tea' }, { text: 'Coffee' }],
    });
    await assert.rejects(
      () => updatePost(poll.id, aliceId, { body: 'Changed?' }, { systemRole: 'User' }),
      (err) => err?.code === 'BUZZ_POLL_EDIT_FORBIDDEN' || err?.status === 403,
    );
    await assert.rejects(
      () => deletePost(poll.id, bobId, { systemRole: 'Admin' }, {
        deletionReason: 'Admin attempt should fail',
      }),
      (err) => err?.code === 'BUZZ_FORBIDDEN' || err?.status === 403,
    );
    const takenDown = await deletePost(poll.id, bobId, { systemRole: 'Super Admin' }, {
      deletionReason: 'Super Admin takedown',
    });
    assert.equal(takenDown.deleted, true);

    const feed = await listFeed(aliceId, { page: 1, limit: 20 });
    assert.ok(!feed.data.some((row) => row.id === poll.id || row.id === post.id));
  } finally {
    const posts = await BuzzPost.find({ authorId: { $in: [aliceId, bobId] } });
    for (const row of posts) await BuzzPost.deleteOne({ _id: row._id });
    await User.deleteOne({ _id: aliceId });
    await User.deleteOne({ _id: bobId });
  }
});

test('buzz attachments keep durable keys for GIF uploads and re-sign stored links', () => {
  const gifRows = normalizeAttachments([
    {
      fileId: 'gif-1',
      fileName: 'preview.gif',
      mimeType: 'image/gif',
      path: '/uploads/buzz/preview.gif',
      url: '/api/v1/files/signed?token=',
    },
  ]);
  assert.equal(gifRows.length, 1);
  assert.equal(gifRows[0].urlKey, 'buzz/preview.gif');
  assert.match(gifRows[0].url, /^\/api\/v1\/files\/signed\?token=/);

  const staleSigned = signUploadFileUrl('buzz/existing.gif');
  const resigned = normalizeAttachments([
    {
      fileId: 'gif-2',
      fileName: 'existing.gif',
      mimeType: 'image/gif',
      url: staleSigned,
    },
  ]);
  assert.equal(resigned.length, 1);
  assert.equal(resigned[0].urlKey, 'buzz/existing.gif');
  assert.match(resigned[0].url, /^\/api\/v1\/files\/signed\?token=/);
});
