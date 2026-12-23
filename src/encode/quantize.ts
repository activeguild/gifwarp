// Colors are bucketed at 5 bits per channel, which is the resolution the human
// eye stops caring about for palette selection and keeps the histogram at a
// cache-friendly 32K entries.
const BITS = 5;
const SIDE = 1 << BITS; // 32
const BINS = SIDE * SIDE * SIDE; // 32768

let histCount: Uint32Array | null = null;
let histSum: Float64Array | null = null;

function histograms(): [Uint32Array, Float64Array] {
  if (!histCount) histCount = new Uint32Array(BINS);
  else histCount.fill(0);
  if (!histSum) histSum = new Float64Array(BINS * 3);
  else histSum.fill(0);
  return [histCount, histSum];
}

interface Box {
  start: number;
  end: number;
  count: number;
  rMin: number;
  rMax: number;
  gMin: number;
  gMax: number;
  bMin: number;
  bMax: number;
}

function measure(bins: Int32Array, counts: Uint32Array, start: number, end: number): Box {
  let count = 0;
  let rMin = 255;
  let rMax = 0;
  let gMin = 255;
  let gMax = 0;
  let bMin = 255;
  let bMax = 0;

  for (let i = start; i < end; i++) {
    const bin = bins[i];
    count += counts[bin];
    const r = (bin >> (BITS * 2)) & (SIDE - 1);
    const g = (bin >> BITS) & (SIDE - 1);
    const b = bin & (SIDE - 1);
    if (r < rMin) rMin = r;
    if (r > rMax) rMax = r;
    if (g < gMin) gMin = g;
    if (g > gMax) gMax = g;
    if (b < bMin) bMin = b;
    if (b > bMax) bMax = b;
  }
  return { start, end, count, rMin, rMax, gMin, gMax, bMin, bMax };
}

/**
 * Orders `bins[start, end)` by one 5-bit channel. A counting sort: there are
 * only 32 keys, and it is stable, so equal keys keep their relative order.
 */
function sortByChannel(
  bins: Int32Array,
  start: number,
  end: number,
  shift: number,
  scratch: Int32Array,
): void {
  const next = new Int32Array(SIDE + 1);
  for (let i = start; i < end; i++) next[((bins[i] >> shift) & (SIDE - 1)) + 1]++;
  for (let key = 1; key < SIDE; key++) next[key] += next[key - 1];
  for (let i = start; i < end; i++) {
    const bin = bins[i];
    scratch[next[(bin >> shift) & (SIDE - 1)]++] = bin;
  }
  bins.set(scratch.subarray(0, end - start), start);
}

/**
 * Collects the exact colors of one or more images that together have few enough
 * of them to fit in the palette, or gives up as soon as it finds one too many.
 *
 * Worth the extra pass: it makes "an image with at most `maxColors` colors
 * encodes losslessly" a guarantee, which the 5-bit histogram below cannot make
 * because distinct colors can share a bin. On a photograph it bails out within
 * the first few hundred pixels.
 */
export function exactPalette(
  images: Iterable<Uint8Array | Uint8ClampedArray>,
  maxColors: number,
  alphaThreshold: number,
): Uint8Array | null {
  const seen = new Map<number, number>();

  for (const rgba of images) {
    const pixelCount = (rgba.length / 4) | 0;
    let last = -1; // Flat images are mostly runs, which need no lookup.
    for (let i = 0, p = 0; i < pixelCount; i++, p += 4) {
      if (rgba[p + 3] < alphaThreshold) continue;
      const key = (rgba[p] << 16) | (rgba[p + 1] << 8) | rgba[p + 2];
      if (key === last) continue;
      last = key;
      if (seen.has(key)) continue;
      if (seen.size === maxColors) return null;
      seen.set(key, seen.size);
    }
  }
  if (seen.size === 0) return null;

  const palette = new Uint8Array(seen.size * 3);
  for (const [key, index] of seen) {
    palette[index * 3] = (key >> 16) & 0xff;
    palette[index * 3 + 1] = (key >> 8) & 0xff;
    palette[index * 3 + 2] = key & 0xff;
  }
  return palette;
}

/**
 * Chooses up to `maxColors` representative colors with median cut.
 *
 * Pixels whose alpha is below `alphaThreshold` are ignored, so a mostly
 * transparent frame still spends its whole palette on visible color.
 *
 * @param rgba Source pixels, 4 bytes each.
 * @param maxColors Palette size to aim for, 1 to 256.
 * @param alphaThreshold Alpha below this counts as fully transparent.
 * @returns Packed RGB triplets; may be shorter than `maxColors` for flat images.
 */
export function quantize(
  rgba: Uint8Array | Uint8ClampedArray,
  maxColors: number,
  alphaThreshold = 128,
): Uint8Array {
  // Truncated, because a fractional target would never equal a color count and
  // so would never stop the exact pass below.
  const target = Math.max(1, Math.min(256, Math.trunc(maxColors) || 1));
  const exact = exactPalette([rgba], target, alphaThreshold);
  if (exact) return exact;

  const [counts, sums] = histograms();
  const pixelCount = (rgba.length / 4) | 0;

  for (let i = 0, p = 0; i < pixelCount; i++, p += 4) {
    if (rgba[p + 3] < alphaThreshold) continue;
    const r = rgba[p];
    const g = rgba[p + 1];
    const b = rgba[p + 2];
    const bin = ((r >> 3) << (BITS * 2)) | ((g >> 3) << BITS) | (b >> 3);
    counts[bin]++;
    const s = bin * 3;
    sums[s] += r;
    sums[s + 1] += g;
    sums[s + 2] += b;
  }

  let used = 0;
  for (let bin = 0; bin < BINS; bin++) if (counts[bin] !== 0) used++;
  if (used === 0) return new Uint8Array(3); // Fully transparent frame: one black entry.

  const bins = new Int32Array(used);
  for (let bin = 0, i = 0; bin < BINS; bin++) if (counts[bin] !== 0) bins[i++] = bin;

  const sorted = new Int32Array(used);
  const boxes: Box[] = [measure(bins, counts, 0, used)];

  while (boxes.length < target) {
    // Split whichever box covers the most pixels across the widest color range;
    // pixel count alone over-serves large flat areas, range alone over-serves
    // stray outliers.
    let bestIndex = -1;
    let bestScore = 0;
    for (let i = 0; i < boxes.length; i++) {
      const box = boxes[i];
      if (box.end - box.start < 2) continue;
      const range = Math.max(box.rMax - box.rMin, box.gMax - box.gMin, box.bMax - box.bMin);
      const score = box.count * (range + 1);
      if (score > bestScore) {
        bestScore = score;
        bestIndex = i;
      }
    }
    if (bestIndex === -1) break;

    const box = boxes[bestIndex];
    const rRange = box.rMax - box.rMin;
    const gRange = box.gMax - box.gMin;
    const bRange = box.bMax - box.bMin;
    const shift = rRange >= gRange && rRange >= bRange ? BITS * 2 : gRange >= bRange ? BITS : 0;

    sortByChannel(bins, box.start, box.end, shift, sorted);

    // Cut where half the box's pixels lie, not half its colors.
    const half = box.count / 2;
    let running = 0;
    let cut = box.start;
    for (let i = box.start; i < box.end - 1; i++) {
      running += counts[bins[i]];
      cut = i + 1;
      if (running >= half) break;
    }

    boxes[bestIndex] = measure(bins, counts, box.start, cut);
    boxes.push(measure(bins, counts, cut, box.end));
  }

  const palette = new Uint8Array(boxes.length * 3);
  for (let i = 0; i < boxes.length; i++) {
    const box = boxes[i];
    let count = 0;
    let r = 0;
    let g = 0;
    let b = 0;
    for (let j = box.start; j < box.end; j++) {
      const bin = bins[j];
      const n = counts[bin];
      count += n;
      r += sums[bin * 3];
      g += sums[bin * 3 + 1];
      b += sums[bin * 3 + 2];
    }
    if (count === 0) continue;
    palette[i * 3] = Math.round(r / count);
    palette[i * 3 + 1] = Math.round(g / count);
    palette[i * 3 + 2] = Math.round(b / count);
  }
  return palette;
}

/**
 * Maps arbitrary colors onto a fixed palette, memoizing what it has already
 * resolved so a full frame costs far fewer than one nearest search per pixel.
 *
 * The memo is a direct-mapped cache indexed by the color's top 5 bits per
 * channel. In the 32-thousandth of the color space where a palette entry
 * actually lives, the cache is checked against the full 24-bit color so that
 * two neighbouring colors are never confused for one another — that is what
 * lets an image whose colors are all in the palette come back out bit for bit.
 * Everywhere else the bin's answer is reused as-is, because no exact palette
 * color is at stake and the error is smaller than the bin.
 *
 * Bins that do hold a palette entry are where most of an image's pixels land,
 * so each of them also keeps the short list of entries that can be nearest to
 * any color inside it, and only those are searched.
 *
 * An `excludedIndex` takes one entry out of the search, so that a slot
 * reserved for transparency is never handed out to an opaque color.
 */
export class PaletteMapper {
  /** The palette being mapped onto, as packed RGB triplets. */
  readonly palette: Uint8Array;
  /** Number of entries in {@link PaletteMapper.palette}. */
  readonly size: number;
  /** Palette index that {@link PaletteMapper.nearest} never returns, or -1. */
  readonly excludedIndex: number;

  private readonly cacheTag = new Int32Array(BINS).fill(-1);
  private readonly cacheValue = new Uint8Array(BINS);
  private readonly exactBins = new Uint8Array(BINS);
  private readonly candidates: (Uint8Array | undefined)[] = new Array(BINS);
  private readonly r: Uint8Array;
  private readonly g: Uint8Array;
  private readonly b: Uint8Array;
  /** Every index that may be handed out, in order. */
  private readonly all: Uint8Array;

  constructor(palette: Uint8Array, excludedIndex = -1) {
    this.palette = palette;
    this.size = Math.min(256, (palette.length / 3) | 0);
    this.excludedIndex = excludedIndex >= 0 && excludedIndex < this.size ? excludedIndex : -1;
    if (this.excludedIndex >= 0 && this.size < 2) {
      throw new RangeError("A palette with one entry has nothing left once that entry is excluded");
    }
    this.all = Uint8Array.from({ length: this.size }, (_, i) => i).filter(
      (i) => i !== this.excludedIndex,
    );
    this.r = new Uint8Array(this.size);
    this.g = new Uint8Array(this.size);
    this.b = new Uint8Array(this.size);
    for (let i = 0; i < this.size; i++) {
      this.r[i] = palette[i * 3];
      this.g[i] = palette[i * 3 + 1];
      this.b[i] = palette[i * 3 + 2];
      if (i === this.excludedIndex) continue;
      const bin =
        ((this.r[i] >> 3) << (BITS * 2)) | ((this.g[i] >> 3) << BITS) | (this.b[i] >> 3);
      this.exactBins[bin] = 1;
    }
  }

  /** Index of the palette entry closest to the given color, by squared error. */
  nearest(r: number, g: number, b: number): number {
    const slot = ((r >> 3) << (BITS * 2)) | ((g >> 3) << BITS) | (b >> 3);
    const tag = (r << 16) | (g << 8) | b;
    const stored = this.cacheTag[slot];
    if (stored === tag) return this.cacheValue[slot];
    if (stored !== -1 && this.exactBins[slot] === 0) return this.cacheValue[slot];

    let list = this.all;
    if (this.exactBins[slot] !== 0) {
      list = this.candidates[slot] ??= this.candidatesFor(slot);
    }
    let best = list[0];
    let bestDistance = Infinity;
    for (let k = 0; k < list.length; k++) {
      const i = list[k];
      const dr = r - this.r[i];
      const dg = g - this.g[i];
      const db = b - this.b[i];
      const distance = dr * dr + dg * dg + db * db;
      if (distance < bestDistance) {
        bestDistance = distance;
        best = i;
        if (distance === 0) break;
      }
    }
    this.cacheTag[slot] = tag;
    this.cacheValue[slot] = best;
    return best;
  }

  /**
   * Every entry that could be the nearest one to some color in a bin, in index
   * order so that ties resolve exactly as they would over the whole palette.
   *
   * An entry is ruled out when even its closest approach to the bin is farther
   * than some other entry's worst case. The bin is taken as the closed cube
   * [low, low + 8], since dithering asks about fractional colors.
   */
  private candidatesFor(slot: number): Uint8Array {
    const width = 1 << (8 - BITS);
    const lowR = ((slot >> (BITS * 2)) & (SIDE - 1)) * width;
    const lowG = ((slot >> BITS) & (SIDE - 1)) * width;
    const lowB = (slot & (SIDE - 1)) * width;

    const closest = new Float64Array(this.all.length);
    let bound = Infinity;
    for (let k = 0; k < this.all.length; k++) {
      const i = this.all[k];
      let near = 0;
      let far = 0;
      for (const offset of [this.r[i] - lowR, this.g[i] - lowG, this.b[i] - lowB]) {
        const outside = offset < 0 ? -offset : offset > width ? offset - width : 0;
        const across = Math.max(Math.abs(offset), Math.abs(offset - width));
        near += outside * outside;
        far += across * across;
      }
      closest[k] = near;
      if (far < bound) bound = far;
    }
    return this.all.filter((_, k) => closest[k] <= bound);
  }

  /** Red channel of a palette entry. */
  red(index: number): number {
    return this.r[index];
  }

  /** Green channel of a palette entry. */
  green(index: number): number {
    return this.g[index];
  }

  /** Blue channel of a palette entry. */
  blue(index: number): number {
    return this.b[index];
  }
}
