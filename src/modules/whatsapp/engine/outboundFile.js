/**
 * Files Tylo One sends on WhatsApp. They are read from our own storage and uploaded to Meta when
 * the message goes out, so no public link to the file is ever created.
 */
import sharp from 'sharp';
import { configureSharpForLowMemory } from '../../../storage/media/sharpConfig.js';
import { openUploadReadStream, resolveUploadLocation } from '../../../storage/serveUpload.js';
import { ProviderError, toProviderError } from '../provider/errors.js';
import { LIMITS, MESSAGE_TYPE } from '../whatsapp.constants.js';

const PHOTO = /\.(jpe?g|png|webp|gif|bmp|tiff?|avif)$/i;
const DOCUMENTS = {
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};
/** Large enough to read a photographed form, and well under WhatsApp's 5 MB limit for photos. */
const PHOTO_EDGE = 2048;

const extensionOf = (key) => String(key || '').split('.').pop().toLowerCase();

/** image | document, or null for a kind of file WhatsApp does not accept. */
export function fileTypeOf(key) {
  if (PHOTO.test(String(key || ''))) return MESSAGE_TYPE.IMAGE;
  return DOCUMENTS[extensionOf(key)] ? MESSAGE_TYPE.DOCUMENT : null;
}

/** True when the file is in our storage and WhatsApp accepts its kind. */
export async function canSendFile(key) {
  if (!fileTypeOf(key)) return false;
  return resolveUploadLocation(key).then(() => true, () => false);
}

/** WhatsApp shows only JPEG and PNG photos, and ours are kept as WebP. Re-saving also drops any hidden location data. */
async function readFile(key) {
  const { stream } = await openUploadReadStream(key);
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > LIMITS.MEDIA_MAX_BYTES) throw new ProviderError('File is too large', { kind: 'permanent', code: 'MEDIA_SIZE' });
    chunks.push(chunk);
  }
  const data = Buffer.concat(chunks);
  if (fileTypeOf(key) === MESSAGE_TYPE.DOCUMENT) return { data, mimeType: DOCUMENTS[extensionOf(key)] };
  configureSharpForLowMemory();
  try {
    const jpeg = await sharp(data, { failOn: 'none' })
      .rotate()
      .resize({ width: PHOTO_EDGE, height: PHOTO_EDGE, fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#ffffff' })
      .jpeg({ quality: 82 })
      .toBuffer();
    return { data: jpeg, mimeType: 'image/jpeg' };
  } catch {
    throw new ProviderError('This photo could not be opened', { kind: 'permanent', code: 'MEDIA_FORMAT' });
  }
}

const cardMakers = new Map();

/** `make(name)` returns the JPEG of a personal card, or null to send the shared picture instead. */
export function registerCardMaker(kind, make) {
  cardMakers.set(kind, make);
}

/**
 * Swaps a template's shared picture for one with the person's name. It is made as the message goes
 * out and given only to Meta. On any problem the shared picture stays, so the message still goes.
 */
export async function personaliseCard(provider, { card, ...payload }) {
  try {
    const data = await cardMakers.get(card.kind)?.(card.name);
    if (!data) return payload;
    const id = await provider.uploadMedia({ data, mimeType: 'image/jpeg', name: `${card.kind}.jpg` });
    const components = payload.template.components.map((c) => (
      c.type === 'header' ? { ...c, parameters: [{ type: 'image', image: { id } }] } : c));
    return { ...payload, template: { ...payload.template, components } };
  } catch (error) {
    console.warn(`[whatsapp] ${card.kind} card not personalised:`, error?.code || error?.message || error);
    return payload;
  }
}

/**
 * Uploads the file named in a stored payload and returns the payload Meta expects. The person gets
 * nothing in this step, so any doubtful failure is safe to repeat.
 */
export async function uploadPayloadFile(provider, { upload, ...payload }) {
  try {
    const file = await readFile(upload.key);
    const id = await provider.uploadMedia({ ...file, name: upload.name });
    return { ...payload, [payload.type]: { ...payload[payload.type], id } };
  } catch (error) {
    const err = toProviderError(error);
    if (err.kind === 'ambiguous') err.kind = 'retryable';
    throw err;
  }
}
