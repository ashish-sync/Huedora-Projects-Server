import { readFile } from 'node:fs/promises';

const FOLDER = new URL('./images/', import.meta.url);

/**
 * Files for the `cid:tylo-<name>` pictures an email uses, so they show without "display images".
 * Draw or change them with scripts/build-email-images.mjs. A missing picture never stops an email.
 */
export async function inlineImagesFor(html) {
  const names = [...new Set([...String(html || '').matchAll(/"cid:tylo-([a-z0-9-]+)"/g)].map((m) => m[1]))];
  const files = await Promise.all(names.map(async (name) => {
    try {
      return {
        filename: `${name}.png`,
        contentType: 'image/png',
        contentDisposition: 'inline',
        cid: `tylo-${name}`,
        content: await readFile(new URL(`${name}.png`, FOLDER)),
      };
    } catch {
      return null;
    }
  }));
  return files.filter(Boolean);
}
