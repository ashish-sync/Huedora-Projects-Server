/**
 * Sticker / GIF attached to a Buzz post or poll (one per post).
 *
 * sticker: { kind: 'sticker', id }                      -> artwork ships with the client
 * gif:     { kind: 'gif', id, url, stillUrl, title, width, height } -> hosted by GIPHY
 *
 * GIPHY files are never downloaded or re-hosted here (their API rules forbid it); only the
 * GIPHY address is kept, and only addresses on GIPHY's own media hosts are accepted.
 */
const STICKER_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const GIF_ID = /^[A-Za-z0-9]{1,64}$/;
const GIPHY_HOST = /^(?:media\d*|i)\.giphy\.com$/;
const MAX_URL = 600;
const MAX_TITLE = 140;

function giphyUrl(value) {
  const raw = String(value || '').trim();
  if (!raw || raw.length > MAX_URL) return '';
  try {
    const url = new URL(raw);
    const safe = url.protocol === 'https:' && GIPHY_HOST.test(url.hostname)
      && !url.port && !url.username && !url.password;
    // Keep GIPHY's address exactly as given (they ask for query params to stay intact).
    return safe ? raw : '';
  } catch {
    return '';
  }
}

function dimension(value) {
  const n = Math.round(Number(value));
  return Number.isFinite(n) && n > 0 && n <= 4000 ? n : 0;
}

/** Clean media object, or null when there is none / it is not acceptable. */
export function normalizeBuzzMedia(media) {
  if (!media || typeof media !== 'object' || Array.isArray(media)) return null;
  const id = String(media.id || '').trim();
  if (media.kind === 'sticker') {
    return id.length <= 48 && STICKER_ID.test(id) ? { kind: 'sticker', id } : null;
  }
  if (media.kind === 'gif') {
    const url = giphyUrl(media.url);
    if (!GIF_ID.test(id) || !url) return null;
    return {
      kind: 'gif',
      id,
      url,
      stillUrl: giphyUrl(media.stillUrl),
      title: String(media.title || '').trim().slice(0, MAX_TITLE),
      width: dimension(media.width),
      height: dimension(media.height),
    };
  }
  return null;
}
