import test from 'node:test';
import assert from 'node:assert/strict';
import { User } from '../users/user.model.js';
import { BuzzComment, BuzzPost } from './buzz.model.js';
import {
  addComment,
  createPost,
  getPost,
  listComments,
  listFeed,
  toggleLike,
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

    const unliked = await toggleLike(post.id, bobId);
    assert.equal(unliked.likeCount, 0);
    assert.equal(unliked.likedByMe, false);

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

  try {
    const poll = await createPost(aliceId, {
      type: 'poll',
      body: 'Team lunch?',
      pollOptions: [{ text: 'Pizza' }, { text: 'Salad' }, { text: 'Biryani' }],
    });
    assert.equal(poll.type, 'poll');
    assert.equal(poll.poll.options.length, 3);
    assert.equal(poll.poll.totalVotes, 0);

    const firstOpt = poll.poll.options[0].id;
    const voted = await votePoll(poll.id, bobId, firstOpt);
    assert.equal(voted.poll.totalVotes, 1);
    assert.equal(voted.poll.myOptionId, firstOpt);
    assert.equal(voted.poll.options[0].votes, 1);

    const switched = await votePoll(poll.id, bobId, poll.poll.options[1].id);
    assert.equal(switched.poll.totalVotes, 1);
    assert.equal(switched.poll.myOptionId, poll.poll.options[1].id);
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
