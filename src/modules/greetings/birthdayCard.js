/** Puts a person's name on the Tylo birthday card. */
import fs from 'fs';
import { fileURLToPath } from 'url';
import * as fontkit from 'fontkit';
import sharp from 'sharp';
import { configureSharpForLowMemory } from '../../storage/media/sharpConfig.js';

const ASSETS = new URL('../../../assets/greetings/', import.meta.url);

/**
 * The card and where the name goes. A new design of any size needs only these changed: places and
 * letter sizes are parts of the card's width, except `middle`, a part of its height.
 */
export const CARD_DESIGN = {
  picture: fileURLToPath(new URL('birthday-card-without-name.jpg', ASSETS)),
  font: fileURLToPath(new URL('lora-latin-700-normal.woff2', ASSETS)),
  colour: '#a80008',
  centre: 0.4978,
  middle: 0.5845,
  maxWidth: 0.43,
  size: 0.074,
  minSize: 0.0155,
};

const fonts = new Map();

function openFont(file) {
  if (!fonts.has(file)) fonts.set(file, fontkit.create(fs.readFileSync(file)));
  return fonts.get(file);
}

/**
 * JPEG of the card with this name, or null when the name can't be shown well: letters the card's
 * font does not have, or far too long. The letters are drawn as shapes, so the server needs no fonts.
 */
export async function makeBirthdayCard(name, design = CARD_DESIGN) {
  const text = String(name || '').replace(/\s+/g, ' ').trim();
  if (!text) return null;
  const font = openFont(design.font);
  const { glyphs, positions, advanceWidth } = font.layout(text);
  if (glyphs.some((glyph) => glyph.id === 0)) return null;
  const size = Math.min(design.size, (design.maxWidth * font.unitsPerEm) / advanceWidth);
  if (size < design.minSize) return null;

  configureSharpForLowMemory();
  const { width, height } = await sharp(design.picture).metadata();
  const scale = (size * width) / font.unitsPerEm;
  const left = design.centre * width - (advanceWidth * scale) / 2;
  const baseline = design.middle * height + (font.capHeight * scale) / 2;
  let x = 0;
  const letters = glyphs.map((glyph, i) => {
    const at = x + positions[i].xOffset;
    x += positions[i].xAdvance;
    return `<path transform="translate(${at} ${positions[i].yOffset})" d="${glyph.path.toSVG()}"/>`;
  });
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">`
    + `<g fill="${design.colour}" transform="translate(${left} ${baseline}) scale(${scale} ${-scale})">${letters.join('')}</g></svg>`;
  return sharp(design.picture).composite([{ input: Buffer.from(svg) }]).jpeg({ quality: 88 }).toBuffer();
}
