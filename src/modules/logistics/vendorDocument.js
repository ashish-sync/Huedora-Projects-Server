/** Vendor Master document helpers: a GST certificate, PAN or agreement, as a PDF or a photo. */

export const VENDOR_FILE_TYPES = ['.pdf', '.png', '.jpg', '.jpeg', '.webp'];

export function vendorFileRef(file) {
  if (!file) return null;
  return {
    filename: file.filename,
    name: file.originalname,
    url: `/uploads/logistics/vendors/${file.filename}`,
    mimeType: file.mimetype || 'application/octet-stream',
  };
}
