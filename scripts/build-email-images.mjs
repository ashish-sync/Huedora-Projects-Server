/**
 * Draws the small pictures used inside TYLO ONE emails.
 * Run from Server: node scripts/build-email-images.mjs
 * The server attaches its copy to the email; the website copy is for the previews in Email Centre.
 */
import { copyFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'src/modules/emailCenter/images');
const web = path.join(root, '../Client/public/brand/email');

const NAVY = '#0B2A47';
const icon = (color, body, size = 64) => `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
const TENT = '<path d="M12 4 2.5 20h19L12 4Z"/><path d="M12 12.5 8 20h8l-4-7.5Z"/>';

const pictures = {
  tent: icon('#0F7A4F', TENT),
  photo: icon('#1D62B0', '<rect x="3" y="3" width="18" height="18" rx="2.5"/><circle cx="8.6" cy="8.6" r="1.7"/><path d="m21 15.5-5-5L7 21"/>'),
  warning: icon('#D9640B', '<path d="M10.3 3.9 2 18a2 2 0 0 0 1.7 3h16.6a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z"/><path d="M12 9v4.5M12 17.2v.1"/>'),
  grid: icon('#4B32A8', '<rect x="3" y="3" width="7" height="7" rx="1.6"/><rect x="14" y="3" width="7" height="7" rx="1.6"/><rect x="3" y="14" width="7" height="7" rx="1.6"/><rect x="14" y="14" width="7" height="7" rx="1.6"/>'),
  person: icon('#27455F', '<circle cx="12" cy="7.5" r="4"/><path d="M4 21v-1.5a5 5 0 0 1 5-5h6a5 5 0 0 1 5 5V21"/>', 32),
  clock: icon('#27455F', '<circle cx="12" cy="12" r="9.5"/><path d="M12 6.5V12l3.5 2"/>', 32),
  clipboard: `<svg xmlns="http://www.w3.org/2000/svg" width="112" height="112" viewBox="0 0 56 56"><rect width="56" height="56" rx="9" fill="#12475F"/><g transform="translate(12 11.5) scale(1.35)" fill="none" stroke="#fff" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="16" height="18" rx="2"/><rect x="8.5" y="1.8" width="7" height="4.4" rx="1.4" fill="#12475F"/><path d="M8.5 11.5h7M8.5 16h4.5"/></g></svg>`,
  'camp-one': `<svg xmlns="http://www.w3.org/2000/svg" width="272" height="72" viewBox="0 0 136 36"><path d="M13.5 3.2A5 5 0 0 1 18 0h113a5 5 0 0 1 5 5v26a5 5 0 0 1-5 5H4a3 3 0 0 1-2.8-4L13.5 3.2Z" fill="#147370"/><g transform="translate(29 9) scale(.78)" fill="none" stroke="#fff" stroke-width="1.9" stroke-linejoin="round">${TENT}</g><text x="54" y="23" font-family="Segoe UI, Arial, sans-serif" font-size="14" font-weight="700" fill="#fff">Camp One</text></svg>`,
  waves: `<svg xmlns="http://www.w3.org/2000/svg" width="560" height="208" viewBox="0 0 280 104"><defs><linearGradient id="g"><stop offset="0" stop-color="${NAVY}"/><stop offset="1" stop-color="#11505F"/></linearGradient></defs><rect width="280" height="104" fill="url(#g)"/><path d="M50 104C120 62 200 48 280 58v46H50Z" fill="#17686F" opacity=".75"/><path d="M165 104C195 60 235 34 280 24v80H165Z" fill="#1F8587" opacity=".55"/></svg>`,
};

await mkdir(out, { recursive: true });
await mkdir(web, { recursive: true });
for (const [name, svg] of Object.entries(pictures)) {
  await sharp(Buffer.from(svg)).png({ palette: name !== 'waves', compressionLevel: 9 }).toFile(path.join(out, `${name}.png`));
}
await sharp(path.join(root, '../Client/public/brand/tylo-logo-clear.png')).resize({ width: 300 })
  .png({ palette: true, quality: 90, compressionLevel: 9 }).toFile(path.join(out, 'logo.png'));
for (const name of [...Object.keys(pictures), 'logo']) await copyFile(path.join(out, `${name}.png`), path.join(web, `${name}.png`));
