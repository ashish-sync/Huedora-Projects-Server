import { defineCollection } from '../../store/filedb.js';

/**
 * Buzz feed posts — employee updates, polls, and company announcements.
 * type: post | poll | announcement
 */
export const BuzzPost = defineCollection('buzz_posts', {
  authorId: null,
  /** post | poll | announcement */
  type: 'post',
  body: '',
  /** Optional short title (polls / announcements). */
  title: '',
  /** Poll choices: [{ id, text }] */
  pollOptions: [],
  /** Poll ballots: [{ optionId, userId }] — one row per selected option. */
  pollVotes: [],
  /** false = single select; true = multiple select. */
  pollAllowMultiple: false,
  /** ISO timestamp when voting closes (null = no deadline). */
  pollClosesAt: null,
  /** Image attachments: [{ fileId, fileName, mimeType, size, urlKey }] */
  attachments: [],
  /** Optional sticker or GIF (posts and polls) — shape in buzzMedia.js; null = none. */
  media: null,
  /** Hide author identity in feed/detail as "Chhupa Rustam". */
  isAnonymous: false,
  likedBy: [],
  /** Unique viewers (for view count). */
  viewedBy: [],
  commentCount: 0,
  isDeleted: false,
});

/** Comments on a Buzz post. */
export const BuzzComment = defineCollection('buzz_comments', {
  postId: null,
  authorId: null,
  body: '',
  isDeleted: false,
});
