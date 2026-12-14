import { GifError } from "../internal/errors.js";
import type { DecodeLimits, ParsedGif } from "../types.js";

/**
 * Limits applied when none are given. They are far above any GIF made to be
 * shown, and low enough that a hostile file cannot make a browser tab allocate
 * gigabytes: an 8192 x 8192 screen is 256 MiB of RGBA.
 */
export const DEFAULT_DECODE_LIMITS: Readonly<Required<DecodeLimits>> = Object.freeze({
  maxInputBytes: 256 * 1024 * 1024,
  maxScreenPixels: 8192 * 8192,
  maxFramePixels: 8192 * 8192,
  maxFrames: 100_000,
  maxTotalPixels: 1024 * 1024 * 1024,
});

const KEYS = Object.keys(DEFAULT_DECODE_LIMITS) as (keyof DecodeLimits)[];

/**
 * Merges caller limits over the defaults. Every limit must be a non-negative
 * number; `Infinity` turns one off.
 */
export function resolveLimits(limits: DecodeLimits | undefined): Required<DecodeLimits> {
  const resolved = { ...DEFAULT_DECODE_LIMITS };
  if (!limits) return resolved;
  for (const key of KEYS) {
    const value = limits[key];
    if (value === undefined) continue;
    if (typeof value !== "number" || Number.isNaN(value) || value < 0) {
      throw new RangeError(`limits.${key} must be a non-negative number, received ${String(value)}`);
    }
    resolved[key] = value;
  }
  return resolved;
}

/**
 * GIF dimensions are 16-bit, so these products stay far below 2^53 and are
 * exact as plain numbers; no 32-bit arithmetic is involved.
 */
export function pixelsOf(width: number, height: number): number {
  return width * height;
}

export function limitError(what: string, value: number, limit: number, offset = -1): GifError {
  return new GifError(`${what} ${value} exceeds the limit of ${limit}`, offset);
}

/**
 * Checks an already parsed GIF, for callers who hand a {@link ParsedGif} to a
 * decode function together with limits stricter than it was parsed with.
 */
export function checkParsedLimits(parsed: ParsedGif, limits: Required<DecodeLimits>): void {
  if (parsed.bytes.length > limits.maxInputBytes) {
    throw limitError("Input size", parsed.bytes.length, limits.maxInputBytes);
  }
  const screen = pixelsOf(parsed.width, parsed.height);
  if (screen > limits.maxScreenPixels) {
    throw limitError("Logical screen pixel count", screen, limits.maxScreenPixels);
  }
  if (parsed.frames.length > limits.maxFrames) {
    throw limitError("Frame count", parsed.frames.length, limits.maxFrames);
  }
  let total = 0;
  for (const frame of parsed.frames) {
    const pixels = pixelsOf(frame.width, frame.height);
    if (pixels > limits.maxFramePixels) {
      throw limitError("Frame pixel count", pixels, limits.maxFramePixels, frame.dataStart);
    }
    total += pixels;
    if (total > limits.maxTotalPixels) {
      throw limitError("Total frame pixel count", total, limits.maxTotalPixels, frame.dataStart);
    }
  }
}
