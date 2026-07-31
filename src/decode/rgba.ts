/** True when this platform stores the low byte of a word first. */
export const LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

/**
 * Packs an RGB color table into 256 machine-order RGBA words.
 *
 * Doing this once per frame turns the per-pixel work into a single 32-bit
 * store, and folds transparency into the table so the inner loop has no branch.
 * Indices past the end of the table become fully zero.
 *
 * @param colorTable Packed RGB triplets, at most 256 entries.
 * @param transparentIndex Index whose alpha becomes 0, or -1 for none.
 * @param out Optional 256-entry destination to fill instead of allocating.
 */
export function packPalette(
  colorTable: Uint8Array,
  transparentIndex = -1,
  out?: Uint32Array,
): Uint32Array {
  const palette = out && out.length >= 256 ? out : new Uint32Array(256);
  const count = Math.min(256, (colorTable.length / 3) | 0);

  if (LITTLE_ENDIAN) {
    for (let i = 0, p = 0; i < count; i++, p += 3) {
      palette[i] = 0xff000000 | (colorTable[p + 2] << 16) | (colorTable[p + 1] << 8) | colorTable[p];
    }
  } else {
    for (let i = 0, p = 0; i < count; i++, p += 3) {
      palette[i] =
        (colorTable[p] << 24) | (colorTable[p + 1] << 16) | (colorTable[p + 2] << 8) | 0xff;
    }
  }
  for (let i = count; i < 256; i++) palette[i] = 0;
  // The transparent entry keeps its color and loses only its alpha, so scaling
  // or filtering the result does not fringe it towards black.
  if (transparentIndex >= 0 && transparentIndex < 256) {
    palette[transparentIndex] &= LITTLE_ENDIAN ? 0x00ffffff : 0xffffff00;
  }

  return palette;
}

/**
 * Expands palette indices into RGBA bytes.
 *
 * @param pixels One palette index per pixel.
 * @param palette 256 machine-order RGBA words from {@link packPalette}.
 * @param out Optional destination of at least `pixels.length * 4` bytes. It
 *   must be 4-byte aligned to take the fast path; misaligned buffers still
 *   work, they just fall back to byte stores.
 */
export function applyPalette(
  pixels: Uint8Array,
  palette: Uint32Array,
  out?: Uint8ClampedArray,
): Uint8ClampedArray {
  const count = pixels.length;
  const rgba = out && out.length >= count * 4 ? out : new Uint8ClampedArray(count * 4);

  if (rgba.byteOffset % 4 === 0) {
    const words = new Uint32Array(rgba.buffer, rgba.byteOffset, count);
    for (let i = 0; i < count; i++) words[i] = palette[pixels[i]];
    return rgba;
  }

  for (let i = 0, o = 0; i < count; i++, o += 4) {
    const word = palette[pixels[i]];
    if (LITTLE_ENDIAN) {
      rgba[o] = word & 0xff;
      rgba[o + 1] = (word >>> 8) & 0xff;
      rgba[o + 2] = (word >>> 16) & 0xff;
      rgba[o + 3] = (word >>> 24) & 0xff;
    } else {
      rgba[o] = (word >>> 24) & 0xff;
      rgba[o + 1] = (word >>> 16) & 0xff;
      rgba[o + 2] = (word >>> 8) & 0xff;
      rgba[o + 3] = word & 0xff;
    }
  }
  return rgba;
}
