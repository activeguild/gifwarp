import type { DitherMode } from "../types.js";
import type { PaletteMapper } from "./quantize.js";

// Kernels as [dx, dy, weight]. Every one of them pushes error forward only, so
// a single left-to-right pass with three rolling error rows covers them all.
const FLOYD_STEINBERG: ReadonlyArray<readonly [number, number, number]> = [
  [1, 0, 7 / 16],
  [-1, 1, 3 / 16],
  [0, 1, 5 / 16],
  [1, 1, 1 / 16],
];

const ATKINSON: ReadonlyArray<readonly [number, number, number]> = [
  [1, 0, 1 / 8],
  [2, 0, 1 / 8],
  [-1, 1, 1 / 8],
  [0, 1, 1 / 8],
  [1, 1, 1 / 8],
  [0, 2, 1 / 8],
];

// 4x4 Bayer matrix, pre-centered on zero and scaled to ±0.5.
const BAYER = new Float32Array(
  [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map((v) => v / 16 - 0.5),
);

function clamp255(value: number): number {
  return value < 0 ? 0 : value > 255 ? 255 : value;
}

/**
 * Converts RGBA pixels to palette indices.
 *
 * Pixels below `alphaThreshold` become `transparentIndex` and are skipped by
 * the error diffusion, so transparent regions never bleed color into their
 * neighbors.
 *
 * @param rgba Source pixels for the region being encoded.
 * @param width Region width in pixels.
 * @param mapper Palette to map onto.
 * @param mode Dithering strategy.
 * @param strength Error diffusion scale, 0 to 1.
 * @param transparentIndex Palette index reserved for transparency, or -1.
 * @param alphaThreshold Alpha below this counts as fully transparent.
 */
export function remap(
  rgba: Uint8Array | Uint8ClampedArray,
  width: number,
  mapper: PaletteMapper,
  mode: DitherMode,
  strength: number,
  transparentIndex: number,
  alphaThreshold: number,
): Uint8Array {
  const pixelCount = (rgba.length / 4) | 0;
  const height = (pixelCount / width) | 0;
  const indices = new Uint8Array(pixelCount);

  if (mode === false) {
    for (let i = 0, p = 0; i < pixelCount; i++, p += 4) {
      indices[i] =
        transparentIndex >= 0 && rgba[p + 3] < alphaThreshold
          ? transparentIndex
          : mapper.nearest(rgba[p], rgba[p + 1], rgba[p + 2]);
    }
    return indices;
  }

  if (mode === "ordered") {
    // Spreading by roughly one palette step keeps banding away without the
    // speckle a full-amplitude threshold matrix produces.
    const amplitude = 32 * strength;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = y * width + x;
        const p = i * 4;
        if (transparentIndex >= 0 && rgba[p + 3] < alphaThreshold) {
          indices[i] = transparentIndex;
          continue;
        }
        const bias = BAYER[(y & 3) * 4 + (x & 3)] * amplitude;
        indices[i] = mapper.nearest(
          clamp255(rgba[p] + bias),
          clamp255(rgba[p + 1] + bias),
          clamp255(rgba[p + 2] + bias),
        );
      }
    }
    return indices;
  }

  const kernel = mode === "atkinson" ? ATKINSON : FLOYD_STEINBERG;
  // Flat copies of the kernel: destructuring a tuple per tap per pixel is slow.
  const taps = kernel.length;
  const tapX = Int32Array.from(kernel, (tap) => tap[0]);
  const tapY = Int32Array.from(kernel, (tap) => tap[1]);
  const tapWeight = Float64Array.from(kernel, (tap) => tap[2]);
  const stride = width * 3;
  // Three rolling rows is enough for the deepest kernel (Atkinson reaches +2).
  let row0 = new Float32Array(stride);
  let row1 = new Float32Array(stride);
  let row2 = new Float32Array(stride);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      const p = i * 4;
      if (transparentIndex >= 0 && rgba[p + 3] < alphaThreshold) {
        indices[i] = transparentIndex;
        continue;
      }
      const e = x * 3;
      const r = clamp255(rgba[p] + row0[e]);
      const g = clamp255(rgba[p + 1] + row0[e + 1]);
      const b = clamp255(rgba[p + 2] + row0[e + 2]);

      const index = mapper.nearest(r, g, b);
      indices[i] = index;

      const errorR = (r - mapper.red(index)) * strength;
      const errorG = (g - mapper.green(index)) * strength;
      const errorB = (b - mapper.blue(index)) * strength;
      if (errorR === 0 && errorG === 0 && errorB === 0) continue;

      for (let k = 0; k < taps; k++) {
        const tx = x + tapX[k];
        if (tx < 0 || tx >= width) continue;
        const dy = tapY[k];
        const weight = tapWeight[k];
        const target = dy === 0 ? row0 : dy === 1 ? row1 : row2;
        const o = tx * 3;
        target[o] += errorR * weight;
        target[o + 1] += errorG * weight;
        target[o + 2] += errorB * weight;
      }
    }
    // Rotate: the row we just finished becomes the scratch two rows ahead.
    const spent = row0;
    row0 = row1;
    row1 = row2;
    row2 = spent;
    row2.fill(0);
  }

  return indices;
}
