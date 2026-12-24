/**
 * Stores one patient's test report. Every patient gets a separate file: the shared upload step
 * reuses identical files, which must not happen here (deleting one could break another).
 */
import fs from 'node:fs';
import path from 'node:path';
import { AppError } from '../../utils/helpers.js';
import { optimizeImageToWebp } from '../../storage/media/optimizeImage.js';
import { renameLocalUpload } from '../../storage/persistUpload.js';

/** @returns {Promise<{ objectKey: string, mimetype: string }>} */
export async function storePatientReport(file) {
  let filePath = file.path;
  let mimetype = file.mimetype;
  if (mimetype.startsWith('image/')) {
    // Re-saved in colour, which also drops phone details such as location from the photo.
    const target = path.join(path.dirname(filePath), `${path.parse(filePath).name}.webp`);
    try {
      const small = await optimizeImageToWebp(filePath);
      const bytes = small.buffer || fs.readFileSync(small.filePath);
      if (small.filePath && ![filePath, target].includes(small.filePath)) fs.rmSync(small.filePath, { force: true });
      fs.writeFileSync(target, bytes);
    } catch (err) {
      console.warn(`[camp] test report photo not readable: ${err?.message || err}`);
      throw new AppError('This photo could not be read. Take it again or use a PDF.', 400, 'VALIDATION_ERROR');
    }
    if (target !== filePath) fs.rmSync(filePath, { force: true });
    filePath = target;
    mimetype = 'image/webp';
  }
  file.path = filePath; // so a later failure still cleans up the right file
  const { objectKey } = await renameLocalUpload(filePath, filePath, { contentType: mimetype, originalName: path.basename(filePath) });
  return { objectKey, mimetype };
}
