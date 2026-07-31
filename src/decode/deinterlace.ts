// GIF's interlacing stores rows in four passes: every 8th row from 0, then
// every 8th from 4, every 4th from 2, and finally every 2nd from 1.
const PASS_OFFSET = [0, 4, 2, 1];
const PASS_STEP = [8, 8, 4, 2];

/**
 * Reorders interlaced rows into top-to-bottom order.
 *
 * Rows are moved with a single `set` per row, so this costs one memcpy per row
 * rather than the per-pixel splice the naive version does.
 *
 * @param pixels Interlaced palette indices, `width * height` long.
 * @param width Frame width in pixels.
 * @param out Optional destination; must not alias `pixels`.
 */
export function deinterlace(pixels: Uint8Array, width: number, out?: Uint8Array): Uint8Array {
  const total = pixels.length;
  const height = (total / width) | 0;
  const dst = out && out.length >= total ? out : new Uint8Array(total);

  let source = 0;
  for (let pass = 0; pass < 4; pass++) {
    const step = PASS_STEP[pass];
    for (let y = PASS_OFFSET[pass]; y < height; y += step) {
      dst.set(pixels.subarray(source, source + width), y * width);
      source += width;
    }
  }
  return dst;
}
