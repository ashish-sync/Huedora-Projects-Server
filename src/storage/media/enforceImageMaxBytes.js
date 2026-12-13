/**
 * System-wide 1 MB ceiling for uploaded images.
 *
 * The browser compresses images before upload (Huedora-Projects
 * src/shared/imageCompression.js); this is the server-side safety net for
 * anything that still arrives above the limit (old clients, scripts, failed
 * browser decode). The image keeps its format and file name so no route has
 * to change: JPEG/WebP step their quality down gently first, and only then
 * shrink dimensions; PNG stays lossless and only shrinks dimensions.
 */
import fs from 'fs/promises';
import sharp from 'sharp';
import { configureSharpForLowMemory } from './sharpConfig.js';
import { withImageProcessGate } from './imageProcessGate.js';

export const IMAGE_MAX_BYTES = 1024 * 1024;

const QUALITY_STEPS = [90, 85, 80];
const RESIZE_QUALITY = 82;
const RESIZE_FACTOR = 0.85;
const MIN_LONG_EDGE = 640;
const MAX_RESIZE_STEPS = 12;

/** jpeg | webp | png, or null when the format is left alone (gif, svg, heic, bmp …). */
export function shrinkableImageFormat(mimetype) {
  const t = String(mimetype || '').toLowerCase();
  if (t === 'image/jpeg' || t === 'image/jpg' || t === 'image/pjpeg') return 'jpeg';
  if (t === 'image/webp') return 'webp';
  if (t === 'image/png') return 'png';
  return null;
}

function encode(input, format, { quality, width } = {}) {
  // rotate() bakes in EXIF orientation, since the encode drops metadata.
  let img = sharp(input, { failOn: 'none' }).rotate();
  if (width) img = img.resize({ width, withoutEnlargement: true });
  if (format === 'jpeg') return img.jpeg({ quality, mozjpeg: true }).toBuffer();
  if (format === 'webp') return img.webp({ quality, effort: 4 }).toBuffer();
  return img.png({ compressionLevel: 9, adaptiveFiltering: true }).toBuffer();
}

/**
 * Re-encode an image buffer until it is at most maxBytes.
 * Returns the smaller buffer, or null when the input is already small enough
 * or its format is not handled.
 */
export async function shrinkImageBuffer(input, mimetype, maxBytes = IMAGE_MAX_BYTES) {
  const format = shrinkableImageFormat(mimetype);
  if (!format || !input || input.length <= maxBytes) return null;
  configureSharpForLowMemory();

  let best = null;
  const keep = (buf) => {
    if (buf && (!best || buf.length < best.length)) best = buf;
    return Boolean(buf && buf.length <= maxBytes);
  };

  if (format !== 'png') {
    for (const quality of QUALITY_STEPS) {
      if (keep(await encode(input, format, { quality }))) return best;
    }
  } else if (keep(await encode(input, format))) {
    return best;
  }

  const meta = await sharp(input, { failOn: 'none' }).metadata();
  const rotated = (meta.orientation || 1) >= 5;
  let width = rotated ? meta.height : meta.width;
  const longEdge = Math.max(meta.width || 0, meta.height || 0);
  if (!width || !longEdge) return best && best.length < input.length ? best : null;
  let edge = longEdge;
  for (let i = 0; i < MAX_RESIZE_STEPS; i += 1) {
    width = Math.max(1, Math.round(width * RESIZE_FACTOR));
    edge = Math.round(edge * RESIZE_FACTOR);
    if (keep(await encode(input, format, { quality: RESIZE_QUALITY, width }))) return best;
    if (edge <= MIN_LONG_EDGE) break;
  }
  return best && best.length < input.length ? best : null;
}

/** Shrink an image already written to disk in place. Returns the new size, or null if unchanged. */
export async function shrinkStoredImage(filePath, mimetype, size, maxBytes = IMAGE_MAX_BYTES) {
  if (!filePath || !shrinkableImageFormat(mimetype)) return null;
  if (Number.isFinite(size) && size <= maxBytes) return null;
  return withImageProcessGate('enforce-1mb', async () => {
    const input = await fs.readFile(filePath);
    const out = await shrinkImageBuffer(input, mimetype, maxBytes);
    if (!out) return null;
    const tmp = `${filePath}.shrink-tmp`;
    await fs.writeFile(tmp, out);
    await fs.rename(tmp, filePath);
    return out.length;
  }, { bytes: size });
}

/**
 * Wrap a multer storage engine so every image it stores ends up ≤ maxBytes.
 * Any failure keeps the original file: the upload never fails because of this.
 */
export function withImageSizeLimit(storage, { maxBytes = IMAGE_MAX_BYTES } = {}) {
  return {
    _handleFile(req, file, cb) {
      storage._handleFile(req, file, (err, info) => {
        if (err || !info?.path) return cb(err, info);
        shrinkStoredImage(info.path, file.mimetype, info.size, maxBytes)
          .then((nextSize) => {
            if (nextSize) {
              console.info(`[media] image over 1 MB compressed: ${info.size} → ${nextSize} bytes (${file.mimetype})`);
              info.size = nextSize;
            }
            cb(null, info);
          })
          .catch((shrinkErr) => {
            console.warn(`[media] image 1 MB compression skipped: ${shrinkErr?.message || shrinkErr}`);
            cb(null, info);
          });
      });
    },
    _removeFile(req, file, cb) {
      storage._removeFile(req, file, cb);
    },
  };
}
