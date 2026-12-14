/**
 * gifwarp — a zero-dependency GIF encoder and decoder.
 *
 * Decoding:
 * ```ts
 * import { decodeFrames, composeFrames, readGifInfo } from "gifwarp";
 *
 * const frames = decodeFrames(bytes);           // raw frames, RGBA patches
 * const screens = composeFrames(bytes);         // full-canvas RGBA per frame
 * const info = readGifInfo(bytes);              // metadata, no pixels decoded
 * ```
 *
 * Encoding:
 * ```ts
 * import { encodeGif } from "gifwarp";
 *
 * const gif = encodeGif({ width, height, frames: [{ data: rgba, delay: 40 }] });
 * ```
 */

export { GifError } from "./internal/errors.js";
export { Disposal } from "./types.js";

export type {
  ComposedFrame,
  DecodeLimits,
  DecodeOptions,
  DecodedFrame,
  DisposalMethod,
  DitherMode,
  EncodeFrame,
  EncodeInput,
  EncodeOptions,
  FrameSource,
  ParseOptions,
  ParsedGif,
  RawFrame,
} from "./types.js";

export { collectFrameData, parseGif } from "./decode/parse.js";
export { DEFAULT_DECODE_LIMITS } from "./decode/limits.js";
export { decodeFrameIterator, decodeFrames, decodeGif, readGifInfo } from "./decode/decode.js";
export type { DecodedGif } from "./decode/decode.js";
export { GifCompositor, composeFrameIterator, composeFrames } from "./decode/compose.js";
export { lzwDecode } from "./decode/lzw.js";
export { deinterlace } from "./decode/deinterlace.js";
export { applyPalette, packPalette } from "./decode/rgba.js";

export { GifEncoder, encodeGif } from "./encode/encode.js";
export { PaletteMapper, quantize } from "./encode/quantize.js";
export { remap } from "./encode/dither.js";
export { lzwEncode } from "./encode/lzw.js";
