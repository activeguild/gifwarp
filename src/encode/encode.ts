import { ByteWriter } from "../internal/writer.js";
import { GifError } from "../internal/errors.js";
import { Disposal } from "../types.js";
import type {
  DisposalMethod,
  DitherMode,
  EncodeFrame,
  EncodeInput,
  EncodeOptions,
  FrameSource,
} from "../types.js";
import { remap } from "./dither.js";
import { lzwEncode } from "./lzw.js";
import { PaletteMapper, exactPalette, quantize } from "./quantize.js";

/** Largest value a GIF's 16-bit fields can hold. */
const MAX_SHORT = 0xffff;

interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** A whole number of colors from 2 to 256; 256 when unset or not a number. */
function clampColors(maxColors: number | undefined): number {
  return Math.max(2, Math.min(256, Math.trunc(maxColors ?? 256) || 256));
}

/** Rounds a color count up to a legal GIF color table size (2, 4, ... 256). */
function tableSizeFor(colors: number): number {
  let size = 2;
  while (size < colors && size < 256) size <<= 1;
  return size;
}

/**
 * Checks a caller-supplied palette: packed RGB triplets, 1 to 256 entries.
 * Anything else used to be truncated or padded silently.
 */
function validatePalette(palette: Uint8Array, name: string): void {
  if (!(palette instanceof Uint8Array)) throw new GifError(`${name} must be a Uint8Array`);
  if (palette.length === 0 || palette.length % 3 !== 0) {
    throw new GifError(`${name} must hold whole RGB triplets, received ${palette.length} bytes`);
  }
  if (palette.length > 256 * 3) {
    throw new GifError(`${name} has ${palette.length / 3} colors; a GIF allows at most 256`);
  }
}

/**
 * Where the transparent color goes. A palette with a free slot puts it just
 * past the last color; a full 256-color palette has to give up its last entry.
 */
function transparentSlot(colors: number): number {
  return colors < 256 ? colors : 255;
}

function isAligned(view: FrameSource): boolean {
  return view.byteOffset % 4 === 0;
}

function hasTransparentPixels(rgba: FrameSource, threshold: number): boolean {
  for (let p = 3; p < rgba.length; p += 4) {
    if (rgba[p] < threshold) return true;
  }
  return false;
}

/** Whether displaying a frame leaves its pixels available to a later delta. */
function preservesCanvas(disposal: DisposalMethod): boolean {
  return disposal === Disposal.Unspecified || disposal === Disposal.None;
}

/** Smallest rectangle covering every pixel that differs, or `null` if none do. */
function changedRect(
  previous: Uint8ClampedArray,
  current: FrameSource,
  width: number,
  height: number,
): Rect | null {
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;

  if (isAligned(previous) && isAligned(current)) {
    const a = new Uint32Array(previous.buffer, previous.byteOffset, width * height);
    const b = new Uint32Array(current.buffer, current.byteOffset, width * height);
    for (let y = 0; y < height; y++) {
      const row = y * width;
      for (let x = 0; x < width; x++) {
        if (a[row + x] !== b[row + x]) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          maxY = y;
        }
      }
    }
  } else {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const p = (y * width + x) * 4;
        if (
          previous[p] !== current[p] ||
          previous[p + 1] !== current[p + 1] ||
          previous[p + 2] !== current[p + 2] ||
          previous[p + 3] !== current[p + 3]
        ) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          maxY = y;
        }
      }
    }
  }

  if (maxX < 0) return null;
  return { left: minX, top: minY, width: maxX - minX + 1, height: maxY - minY + 1 };
}

/**
 * Copies the changed rectangle out of the frame, zeroing the alpha of pixels
 * that did not change so they encode as transparent and let the previous frame
 * show through.
 *
 * Alpha comes out as exactly 0 or 255, whatever `alphaThreshold` is, so that a
 * skipped pixel can always be told from an opaque one. `hasSkips` is false when
 * no pixel needs the transparent index at all.
 */
function cropWithSkips(
  previous: Uint8ClampedArray,
  current: FrameSource,
  width: number,
  rect: Rect,
  alphaThreshold: number,
): { rgba: Uint8ClampedArray; hasSkips: boolean } {
  const out = new Uint8ClampedArray(rect.width * rect.height * 4);
  let o = 0;
  let hasSkips = false;
  for (let y = 0; y < rect.height; y++) {
    let p = ((rect.top + y) * width + rect.left) * 4;
    for (let x = 0; x < rect.width; x++, p += 4, o += 4) {
      if (
        current[p + 3] < alphaThreshold ||
        (previous[p] === current[p] &&
          previous[p + 1] === current[p + 1] &&
          previous[p + 2] === current[p + 2] &&
          previous[p + 3] === current[p + 3])
      ) {
        hasSkips = true;
        continue; // Leaves RGBA at 0, which the remapper reads as transparent.
      }
      out[o] = current[p];
      out[o + 1] = current[p + 1];
      out[o + 2] = current[p + 2];
      out[o + 3] = 255;
    }
  }
  return { rgba: out, hasSkips };
}

/**
 * Writes GIF frames one at a time.
 *
 * Use this when frames arrive over time — a canvas capture, a render loop, a
 * stream — so nothing has to hold every frame in memory at once. When you do
 * have all the frames up front, {@link encodeGif} is a single call and can pick
 * better defaults because it can look at all of them.
 *
 * ```ts
 * const encoder = new GifEncoder({ width: 320, height: 240, maxColors: 128 });
 * for (const frame of frames) encoder.addFrame(frame, { delay: 40 });
 * const bytes = encoder.finish();
 * ```
 */
export class GifEncoder {
  private readonly writer = new ByteWriter(1 << 16);
  private readonly width: number;
  private readonly height: number;
  private readonly loop: number;
  private readonly maxColors: number;
  private readonly dither: DitherMode;
  private readonly ditherStrength: number;
  private readonly paletteMode: "local" | "global";
  private readonly fixedPalette: Uint8Array | null;
  private readonly optimize: boolean;
  private readonly alphaThreshold: number;
  private readonly disposal: DisposalMethod;
  private readonly comment: string | undefined;

  private transparent: boolean | undefined;
  private globalPalette: Uint8Array | null = null;
  private globalMapper: PaletteMapper | null = null;
  private globalReservedMapper: PaletteMapper | null = null;
  private headerPalette: Uint8Array | null = null;
  private headerTableSize = 0;
  private previous: Uint8ClampedArray | null = null;
  // `previous` is a usable delta base only when its frame was left on screen.
  private previousCanBeBase = false;
  private started = false;
  private finished = false;
  private count = 0;

  constructor(options: EncodeOptions) {
    if (!(options.width >= 1) || !(options.height >= 1)) {
      throw new GifError("Encoder needs a positive width and height");
    }
    if (options.width > MAX_SHORT || options.height > MAX_SHORT) {
      throw new GifError("GIF dimensions are limited to 65535 pixels");
    }
    this.width = options.width | 0;
    this.height = options.height | 0;
    // Both are 16-bit fields: saturate rather than wrap around, which would
    // turn a large loop count into "forever" and a long delay into none.
    this.loop = Math.min(MAX_SHORT, options.loop ?? 0);
    this.maxColors = clampColors(options.maxColors);
    this.dither = options.dither ?? false;
    this.ditherStrength = Math.max(0, Math.min(1, options.ditherStrength ?? 1));
    this.paletteMode = options.palette ?? "local";
    this.fixedPalette = options.fixedPalette ?? null;
    this.optimize = options.optimize !== false;
    this.alphaThreshold = options.alphaThreshold ?? 128;
    this.disposal = options.disposal ?? Disposal.None;
    this.comment = options.comment;
    this.transparent = options.transparent;

    if (this.fixedPalette) {
      validatePalette(this.fixedPalette, "fixedPalette");
      this.globalPalette = this.fixedPalette;
      this.globalMapper = new PaletteMapper(this.fixedPalette);
    }
  }

  /** Number of frames written so far. */
  get frameCount(): number {
    return this.count;
  }

  /**
   * Encodes one frame.
   *
   * @param data `width * height * 4` RGBA bytes for the whole logical screen.
   *   The buffer is never retained; it can be reused immediately.
   * @param frame Per-frame overrides. See {@link EncodeFrame}.
   */
  addFrame(data: FrameSource, frame: Omit<EncodeFrame, "data"> = {}): void {
    if (this.finished) throw new GifError("Encoder has already been finished");
    const expected = this.width * this.height * 4;
    if (data.length !== expected) {
      throw new GifError(`Frame needs ${expected} RGBA bytes, received ${data.length}`);
    }

    // The first frame decides whether this animation uses real transparency,
    // because that choice changes how every later frame has to be written.
    if (this.transparent === undefined) {
      this.transparent = hasTransparentPixels(data, this.alphaThreshold);
    }

    const delay = frame.delay ?? 100;
    let region: Rect = { left: 0, top: 0, width: this.width, height: this.height };
    let source: FrameSource = data;
    let needsTransparentIndex = false;
    let alphaThreshold = this.alphaThreshold;
    let disposal = frame.disposal ?? this.disposal;

    if (this.transparent) {
      // Every frame is a full repaint, cleared afterwards, so holes stay holes.
      disposal = frame.disposal ?? Disposal.RestoreBackground;
      needsTransparentIndex = hasTransparentPixels(data, this.alphaThreshold);
    } else if (
      this.optimize &&
      this.previous &&
      this.previousCanBeBase &&
      preservesCanvas(disposal)
    ) {
      const rect = changedRect(this.previous, data, this.width, this.height);
      if (!rect) {
        this.writeUnchangedFrame(delay, disposal);
        this.count++;
        return;
      }
      region = rect;
      const cropped = cropWithSkips(this.previous, data, this.width, rect, alphaThreshold);
      source = cropped.rgba;
      // With every pixel repainted, the slot is worth more as a color.
      needsTransparentIndex = cropped.hasSkips;
      alphaThreshold = 1; // Cropped alpha is 0 or 255.
    }

    const reserved = needsTransparentIndex ? 1 : 0;
    let palette: Uint8Array;
    let mapper: PaletteMapper | null = null;
    let isGlobal = false;

    if (frame.palette) {
      validatePalette(frame.palette, "frame palette");
      palette = frame.palette;
    } else if (this.globalPalette && this.globalMapper) {
      palette = this.globalPalette;
      mapper = this.globalMapper;
      isGlobal = true;
    } else {
      palette = quantize(source, this.maxColors - reserved, alphaThreshold);
      if (this.paletteMode === "global") {
        this.globalPalette = palette;
        this.globalMapper = new PaletteMapper(palette);
        mapper = this.globalMapper;
        isGlobal = true;
      }
    }

    const colors = Math.min(256, (palette.length / 3) | 0);
    const transparentIndex = needsTransparentIndex ? transparentSlot(colors) : -1;
    // When the transparent slot is one of the palette's own entries, no opaque
    // pixel may be mapped onto it or it would come out see-through.
    const excluded = transparentIndex >= 0 && transparentIndex < colors ? transparentIndex : -1;
    if (excluded >= 0) {
      if (isGlobal) {
        if (!this.globalReservedMapper) {
          this.globalReservedMapper = new PaletteMapper(palette, excluded);
        }
        mapper = this.globalReservedMapper;
      } else {
        mapper = new PaletteMapper(palette, excluded);
      }
    } else if (!mapper) {
      mapper = new PaletteMapper(palette);
    }
    const tableSize = tableSizeFor(Math.max(colors + reserved, 2));

    const indices = remap(
      source,
      region.width,
      mapper,
      this.dither,
      this.ditherStrength,
      transparentIndex,
      alphaThreshold,
    );

    // The global table has to be committed to the header before any frame is
    // written, so the first frame is what decides whether there is one.
    if (!this.started && isGlobal) {
      this.headerTableSize = tableSizeFor(Math.max(colors + 1, 2));
      this.ensureHeader(palette, this.headerTableSize);
    } else {
      this.ensureHeader(null, 0);
    }

    const sharesGlobalTable = isGlobal && palette === this.headerPalette;
    this.writeGraphicsControl(delay, disposal, transparentIndex);
    this.writeImage(
      indices,
      region,
      sharesGlobalTable ? null : palette,
      sharesGlobalTable ? this.headerTableSize : tableSize,
    );

    if (!this.transparent && this.optimize) {
      if (!this.previous) this.previous = new Uint8ClampedArray(expected);
      this.previous.set(data);
      this.previousCanBeBase = preservesCanvas(disposal);
    }
    this.count++;
  }

  /** Writes the trailer and returns the complete GIF. */
  finish(): Uint8Array {
    if (!this.finished) {
      this.ensureHeader(null, 0);
      this.writer.byte(0x3b);
      this.finished = true;
    }
    return this.writer.finish();
  }

  private ensureHeader(globalPalette: Uint8Array | null, tableSize: number): void {
    if (this.started) return;
    this.started = true;
    this.headerPalette = globalPalette;
    this.headerTableSize = globalPalette ? tableSize : 0;

    const writer = this.writer;
    writer.ascii("GIF89a");
    writer.short(this.width);
    writer.short(this.height);

    if (globalPalette && tableSize >= 2) {
      writer.byte(0x80 | 0x70 | (Math.log2(tableSize) - 1));
      writer.byte(0); // Background color index.
      writer.byte(0); // Pixel aspect ratio: unspecified.
      this.writeColorTable(globalPalette, tableSize);
    } else {
      writer.byte(0x70); // No global table, 8 bits of color resolution.
      writer.byte(0);
      writer.byte(0);
    }

    if (this.loop >= 0) {
      writer.ascii("\x21\xff\x0bNETSCAPE2.0");
      writer.byte(3);
      writer.byte(1);
      writer.short(this.loop);
      writer.byte(0);
    }

    if (this.comment) {
      writer.byte(0x21);
      writer.byte(0xfe);
      writer.subBlocks(new TextEncoder().encode(this.comment));
    }
  }

  private writeColorTable(palette: Uint8Array, tableSize: number): void {
    const bytes = tableSize * 3;
    const table = new Uint8Array(bytes);
    table.set(palette.subarray(0, Math.min(palette.length, bytes)));
    this.writer.bytes(table);
  }

  private writeGraphicsControl(
    delay: number,
    disposal: DisposalMethod,
    transparentIndex: number,
  ): void {
    const writer = this.writer;
    writer.byte(0x21);
    writer.byte(0xf9);
    writer.byte(4);
    writer.byte(((disposal & 0x07) << 2) | (transparentIndex >= 0 ? 1 : 0));
    writer.short(Math.max(0, Math.min(MAX_SHORT, Math.round(delay / 10))));
    writer.byte(transparentIndex >= 0 ? transparentIndex : 0);
    writer.byte(0);
  }

  private writeImage(
    indices: Uint8Array,
    rect: Rect,
    localPalette: Uint8Array | null,
    tableSize: number,
  ): void {
    const writer = this.writer;
    writer.byte(0x2c);
    writer.short(rect.left);
    writer.short(rect.top);
    writer.short(rect.width);
    writer.short(rect.height);

    if (localPalette) {
      writer.byte(0x80 | (Math.log2(tableSize) - 1));
      this.writeColorTable(localPalette, tableSize);
    } else {
      writer.byte(0);
    }

    const minCodeSize = Math.max(2, Math.log2(tableSize));
    writer.byte(minCodeSize);
    writer.subBlocks(lzwEncode(minCodeSize, indices));
  }

  /** A frame identical to the last one still has to occupy its share of time. */
  private writeUnchangedFrame(delay: number, disposal: DisposalMethod): void {
    this.ensureHeader(null, 0);
    this.writeGraphicsControl(delay, disposal, 0);
    this.writeImage(new Uint8Array(1), { left: 0, top: 0, width: 1, height: 1 }, new Uint8Array(6), 2);
  }
}

/**
 * Builds one palette that suits every frame, by quantizing a strided sample of
 * all of them together rather than trusting the first frame to be typical.
 *
 * Every pixel is looked at first in case all the colors fit, since a sample can
 * miss a rare color that there was room for.
 */
function buildGlobalPalette(
  frames: readonly EncodeFrame[],
  maxColors: number,
  alphaThreshold: number,
): Uint8Array {
  const exact = exactPalette(
    frames.map((frame) => frame.data),
    maxColors,
    alphaThreshold,
  );
  if (exact) return exact;

  const budget = 1 << 20; // Sample at most ~1M pixels across the animation.
  let total = 0;
  for (const frame of frames) total += frame.data.length >> 2;

  const step = Math.max(1, Math.ceil(total / budget));
  const sampleCount = Math.ceil(total / step);
  const sample = new Uint8Array(sampleCount * 4);

  let out = 0;
  let cursor = 0;
  for (const frame of frames) {
    const pixels = frame.data.length >> 2;
    for (let i = 0; i < pixels; i++, cursor++) {
      if (cursor % step !== 0) continue;
      const p = i * 4;
      sample[out] = frame.data[p];
      sample[out + 1] = frame.data[p + 1];
      sample[out + 2] = frame.data[p + 2];
      sample[out + 3] = frame.data[p + 3];
      out += 4;
    }
  }
  return quantize(sample.subarray(0, out), maxColors, alphaThreshold);
}

/**
 * Encodes a complete animation in one call.
 *
 * Unlike {@link GifEncoder} this can see every frame before it starts, so it
 * detects transparency across the whole animation and can build a global
 * palette from all of them.
 *
 * ```ts
 * const gif = encodeGif({
 *   width, height, frames: [{ data: rgba, delay: 40 }], dither: "floyd-steinberg",
 * });
 * ```
 */
export function encodeGif(input: EncodeInput): Uint8Array {
  const { frames, ...options } = input;
  if (!frames || frames.length === 0) throw new GifError("At least one frame is required");

  const alphaThreshold = options.alphaThreshold ?? 128;
  const transparent =
    options.transparent ??
    frames.some((frame) => hasTransparentPixels(frame.data, alphaThreshold));

  let fixedPalette = options.fixedPalette ?? null;
  if (!fixedPalette && options.palette === "global") {
    // Leave one slot free: optimized and transparent frames both need one.
    fixedPalette = buildGlobalPalette(frames, clampColors(options.maxColors) - 1, alphaThreshold);
  }

  const encoder = new GifEncoder({
    ...options,
    transparent,
    ...(fixedPalette ? { fixedPalette } : {}),
  });

  for (const frame of frames) {
    const { data, ...rest } = frame;
    encoder.addFrame(data, rest);
  }
  return encoder.finish();
}
