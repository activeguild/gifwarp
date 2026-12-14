import type { DecodeOptions, DecodedFrame, ParseOptions, ParsedGif, RawFrame } from "../types.js";
import { collectFrameData, parseGif } from "./parse.js";
import { deinterlace } from "./deinterlace.js";
import { lzwDecode } from "./lzw.js";
import { applyPalette, packPalette } from "./rgba.js";
import { checkParsedLimits, resolveLimits } from "./limits.js";

/** A parsed GIF together with every frame's decoded pixels. */
export interface DecodedGif {
  /** `"GIF87a"` or `"GIF89a"`. */
  readonly version: string;
  /** Logical screen width in pixels. */
  readonly width: number;
  /** Logical screen height in pixels. */
  readonly height: number;
  /** Number of extra loops; `0` means loop forever, `-1` means no loop block. */
  readonly loopCount: number;
  /** Index into the global color table used for the background. */
  readonly backgroundColorIndex: number;
  /** Global color table as packed RGB triplets, or `null` when absent. */
  readonly globalColorTable: Uint8Array | null;
  /** Contents of any comment extension blocks. */
  readonly comments: string[];
  /** Every frame, decoded. */
  readonly frames: DecodedFrame[];
}

let grayscaleTable: Uint8Array | null = null;

/**
 * A GIF may reference no color table at all, which the spec leaves undefined.
 * Substituting a grayscale ramp keeps such files decodable instead of throwing.
 */
function fallbackColorTable(): Uint8Array {
  if (!grayscaleTable) {
    grayscaleTable = new Uint8Array(768);
    for (let i = 0; i < 256; i++) {
      grayscaleTable[i * 3] = i;
      grayscaleTable[i * 3 + 1] = i;
      grayscaleTable[i * 3 + 2] = i;
    }
  }
  return grayscaleTable;
}

interface Scratch {
  pixels?: Uint8Array;
  interlace?: Uint8Array;
  rgba?: Uint8ClampedArray;
  palette: Uint32Array;
}

function decodeRaw(
  bytes: Uint8Array,
  frame: RawFrame,
  index: number,
  wantRgba: boolean,
  scratch: Scratch,
  reuse: boolean,
): DecodedFrame {
  const pixelCount = frame.width * frame.height;
  const data = collectFrameData(bytes, frame);

  let pixels = lzwDecode(
    frame.lzwMinCodeSize,
    data,
    pixelCount,
    reuse ? scratch.pixels : undefined,
  );
  if (reuse) scratch.pixels = pixels;

  if (frame.interlaced) {
    const target = reuse ? scratch.interlace : undefined;
    const ordered = deinterlace(pixels.subarray(0, pixelCount), frame.width, target);
    if (reuse) {
      scratch.interlace = pixels;
      scratch.pixels = ordered;
    }
    pixels = ordered;
  }

  // A reused buffer is sized for the largest frame, so hand back an exact view.
  const view = pixels.length === pixelCount ? pixels : pixels.subarray(0, pixelCount);
  const colorTable = frame.colorTable ?? fallbackColorTable();

  let rgba: Uint8ClampedArray | undefined;
  if (wantRgba) {
    packPalette(colorTable, frame.transparentIndex, scratch.palette);
    rgba = applyPalette(view, scratch.palette, reuse ? scratch.rgba : undefined);
    if (reuse) scratch.rgba = rgba;
    if (rgba.length !== pixelCount * 4) rgba = rgba.subarray(0, pixelCount * 4);
  }

  return {
    left: frame.left,
    top: frame.top,
    width: frame.width,
    height: frame.height,
    delay: frame.delay,
    disposal: frame.disposal,
    transparentIndex: frame.transparentIndex,
    colorTable,
    pixels: view,
    rgba,
    index,
  };
}

/** Whether `source` is already the result of {@link parseGif}. */
export function isParsed(
  source: ArrayBuffer | Uint8Array | Uint8ClampedArray | ParsedGif,
): source is ParsedGif {
  return "frames" in (source as ParsedGif) && "bytes" in (source as ParsedGif);
}

/**
 * Parses `source` unless it already is a {@link ParsedGif}. A parsed GIF was
 * checked against whatever limits it was parsed with, so it is checked again
 * only when this call names limits of its own.
 */
export function toParsed(
  source: ArrayBuffer | Uint8Array | Uint8ClampedArray | ParsedGif,
  options: ParseOptions = {},
): ParsedGif {
  if (!isParsed(source)) return parseGif(source, options);
  if (options.limits) checkParsedLimits(source, resolveLimits(options.limits));
  return source;
}

function maxPixelCount(frames: readonly RawFrame[]): number {
  let max = 0;
  for (const frame of frames) {
    const count = frame.width * frame.height;
    if (count > max) max = count;
  }
  return max;
}

/**
 * Decodes every frame at once.
 *
 * @param source A GIF buffer, or the result of {@link parseGif}.
 * @param options See {@link DecodeOptions}. `reuseBuffers` is ignored here
 *   because all frames stay alive at the same time.
 */
export function decodeFrames(
  source: ArrayBuffer | Uint8Array | Uint8ClampedArray | ParsedGif,
  options: DecodeOptions = {},
): DecodedFrame[] {
  const parsed = toParsed(source, options);
  const wantRgba = options.rgba !== false;
  const scratch: Scratch = { palette: new Uint32Array(256) };
  const frames: DecodedFrame[] = new Array(parsed.frames.length);

  for (let i = 0; i < parsed.frames.length; i++) {
    frames[i] = decodeRaw(parsed.bytes, parsed.frames[i], i, wantRgba, scratch, false);
  }
  return frames;
}

/**
 * Decodes frames one at a time, so the first frame is available without paying
 * for the rest of the file. This is the fastest way to start playback.
 *
 * With `reuseBuffers: true` the pixel and RGBA buffers are shared between
 * iterations: each frame is only valid until the next `next()` call, so copy
 * anything you intend to keep.
 */
export function* decodeFrameIterator(
  source: ArrayBuffer | Uint8Array | Uint8ClampedArray | ParsedGif,
  options: DecodeOptions = {},
): Generator<DecodedFrame, void, undefined> {
  const parsed = toParsed(source, options);
  const wantRgba = options.rgba !== false;
  const reuse = options.reuseBuffers === true;
  const scratch: Scratch = { palette: new Uint32Array(256) };

  if (reuse) {
    const max = maxPixelCount(parsed.frames);
    scratch.pixels = new Uint8Array(max);
    scratch.interlace = new Uint8Array(max);
    if (wantRgba) scratch.rgba = new Uint8ClampedArray(max * 4);
  }

  for (let i = 0; i < parsed.frames.length; i++) {
    yield decodeRaw(parsed.bytes, parsed.frames[i], i, wantRgba, scratch, reuse);
  }
}

/** Parses and decodes a GIF in one call, keeping the file-level metadata. */
export function decodeGif(
  source: ArrayBuffer | Uint8Array | Uint8ClampedArray,
  options: DecodeOptions = {},
): DecodedGif {
  const parsed = parseGif(source, options);
  return {
    version: parsed.version,
    width: parsed.width,
    height: parsed.height,
    loopCount: parsed.loopCount,
    backgroundColorIndex: parsed.backgroundColorIndex,
    globalColorTable: parsed.globalColorTable,
    comments: parsed.comments,
    frames: decodeFrames(parsed, options),
  };
}

/**
 * Reads just the header and block structure: dimensions, frame count, total
 * duration and loop count, without decompressing a single pixel.
 */
export function readGifInfo(
  source: ArrayBuffer | Uint8Array | Uint8ClampedArray,
  options: ParseOptions = {},
): {
  version: string;
  width: number;
  height: number;
  frameCount: number;
  loopCount: number;
  duration: number;
  hasTransparency: boolean;
  isAnimated: boolean;
} {
  const parsed = parseGif(source, options);
  let duration = 0;
  let hasTransparency = false;
  for (const frame of parsed.frames) {
    duration += frame.delay;
    if (frame.transparentIndex >= 0) hasTransparency = true;
  }
  return {
    version: parsed.version,
    width: parsed.width,
    height: parsed.height,
    frameCount: parsed.frames.length,
    loopCount: parsed.loopCount,
    duration,
    hasTransparency,
    isAnimated: parsed.frames.length > 1,
  };
}
