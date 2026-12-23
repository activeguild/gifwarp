import { GifError } from "../internal/errors.js";
import { limitError, pixelsOf, resolveLimits } from "./limits.js";
import type { DisposalMethod, ParseOptions, ParsedGif, RawFrame } from "../types.js";

const EXTENSION = 0x21;
const IMAGE_DESCRIPTOR = 0x2c;
const TRAILER = 0x3b;
const GRAPHICS_CONTROL = 0xf9;
const APPLICATION = 0xff;
const COMMENT = 0xfe;
const PLAIN_TEXT = 0x01;

/** Reads the two ASCII bytes at `offset` as a little-endian 16-bit integer. */
function readShort(bytes: Uint8Array, offset: number): number {
  return bytes[offset] | (bytes[offset + 1] << 8);
}

/** Size in bytes of a Graphics Control Extension's single data block. */
const GRAPHICS_CONTROL_SIZE = 4;
/** LZW minimum code sizes the GIF specification allows. */
const MIN_LZW_CODE_SIZE = 2;
const MAX_LZW_CODE_SIZE = 8;

/** Throws unless `count` bytes starting at `offset` are inside the buffer. */
function need(bytes: Uint8Array, offset: number, count: number, what: string): void {
  if (offset + count > bytes.length) throw new GifError(`Truncated ${what}`, offset);
}

/**
 * Walks the sub-block chain starting at `offset` and returns the offset just
 * past its terminating zero byte. The chain itself is not copied.
 */
function skipSubBlocks(bytes: Uint8Array, offset: number): number {
  while (offset < bytes.length) {
    const size = bytes[offset];
    if (size === 0) return offset + 1;
    if (offset + 1 + size > bytes.length) throw new GifError("Truncated sub-block", offset);
    offset += size + 1;
  }
  throw new GifError("Unterminated sub-block chain", offset);
}

/**
 * Decodes comment bytes. The specification asks for ASCII, so anything else is
 * a guess: UTF-8 when the bytes are valid UTF-8, else one character per byte.
 */
function decodeText(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    let text = "";
    for (let i = 0; i < bytes.length; i++) text += String.fromCharCode(bytes[i]);
    return text;
  }
}

function readSubBlockText(bytes: Uint8Array, offset: number): [string, number] {
  // Joined before decoding: a character may straddle two sub-blocks.
  const next = skipSubBlocks(bytes, offset);
  const joined = new Uint8Array(next - offset);
  let length = 0;
  while (offset < next) {
    const size = bytes[offset];
    if (size === 0) break;
    joined.set(bytes.subarray(offset + 1, offset + 1 + size), length);
    length += size;
    offset += size + 1;
  }
  return [decodeText(joined.subarray(0, length)), next];
}

/**
 * Views the input as bytes without copying. Typed-array views keep their own
 * `byteOffset` and `byteLength`, so a `subarray()` is read as itself rather
 * than as the whole backing buffer.
 */
function toBytes(source: ArrayBuffer | Uint8Array | Uint8ClampedArray): Uint8Array {
  if (source instanceof Uint8Array) return source;
  if (ArrayBuffer.isView(source)) {
    return new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
  }
  return new Uint8Array(source);
}

/**
 * Reads a GIF's structure without decompressing any pixels. Frames keep byte
 * ranges into `source`, so the returned object stays cheap no matter how many
 * frames the file has; nothing is decoded until a decode function asks for it.
 *
 * Two kinds of damage are told apart. A file that simply stops early — inside
 * a frame's image data, or before the trailer — is common in the wild and is
 * accepted by default: the frame is kept with {@link RawFrame.truncated} set
 * and decodes as far as its data goes. A file whose structure is wrong (bad
 * header, wrong block sizes, out-of-range LZW code size, a header or table cut
 * short) always throws.
 *
 * @throws {GifError} when the structure is invalid, or when it is truncated
 *   and `allowTruncated` is `false`.
 */
export function parseGif(
  source: ArrayBuffer | Uint8Array | Uint8ClampedArray,
  options: ParseOptions = {},
): ParsedGif {
  const bytes = toBytes(source);
  const allowTruncated = options.allowTruncated !== false;
  const limits = resolveLimits(options.limits);

  if (bytes.length > limits.maxInputBytes) {
    throw limitError("Input size", bytes.length, limits.maxInputBytes);
  }

  if (bytes.length < 13) throw new GifError("Buffer is too small to be a GIF");
  if (bytes[0] !== 0x47 || bytes[1] !== 0x49 || bytes[2] !== 0x46) {
    throw new GifError("Missing GIF signature");
  }

  const version = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5]);
  if (version !== "GIF87a" && version !== "GIF89a") {
    throw new GifError(`Unsupported GIF version ${JSON.stringify(version)}`, 3);
  }
  const width = readShort(bytes, 6);
  const height = readShort(bytes, 8);
  const packed = bytes[10];
  const backgroundColorIndex = bytes[11];
  const screenPixels = pixelsOf(width, height);
  if (screenPixels > limits.maxScreenPixels) {
    throw limitError("Logical screen pixel count", screenPixels, limits.maxScreenPixels, 6);
  }

  let offset = 13;
  let globalColorTable: Uint8Array | null = null;
  if (packed & 0x80) {
    const size = 3 * (1 << ((packed & 0x07) + 1));
    if (offset + size > bytes.length) throw new GifError("Truncated global color table", offset);
    globalColorTable = bytes.subarray(offset, offset + size);
    offset += size;
  }

  const frames: RawFrame[] = [];
  const comments: string[] = [];
  let loopCount = -1;

  // Graphics control state applies to the *next* image block only.
  let delay = 0;
  let disposal: DisposalMethod = 0;
  let transparentIndex = -1;
  let userInput = false;
  let hasPendingControl = false;
  const clearPendingControl = (): void => {
    delay = 0;
    disposal = 0;
    transparentIndex = -1;
    userInput = false;
    hasPendingControl = false;
  };
  let truncated = true;
  let totalPixels = 0;

  while (offset < bytes.length) {
    const marker = bytes[offset];

    if (marker === TRAILER) {
      truncated = false;
      break;
    }

    if (marker === EXTENSION) {
      need(bytes, offset, 3, "extension block");
      const label = bytes[offset + 1];
      let cursor = offset + 2;

      if (label === GRAPHICS_CONTROL) {
        const blockSize = bytes[cursor];
        if (blockSize !== GRAPHICS_CONTROL_SIZE) {
          throw new GifError(
            `Graphics control extension has block size ${blockSize}, expected ${GRAPHICS_CONTROL_SIZE}`,
            cursor,
          );
        }
        need(bytes, cursor, 1 + blockSize, "graphics control extension");
        const flags = bytes[cursor + 1];
        disposal = ((flags >> 2) & 0x07) as DisposalMethod;
        userInput = (flags & 0x02) !== 0;
        delay = readShort(bytes, cursor + 2) * 10;
        transparentIndex = flags & 0x01 ? bytes[cursor + 4] : -1;
        hasPendingControl = true;
        cursor = skipSubBlocks(bytes, cursor + 1 + blockSize);
      } else if (label === APPLICATION) {
        const blockSize = bytes[cursor];
        need(bytes, cursor, 1 + blockSize, "application extension");
        let identifier = "";
        for (let i = cursor + 1; i < cursor + 1 + blockSize && i < bytes.length; i++) {
          identifier += String.fromCharCode(bytes[i]);
        }
        const dataStart = cursor + 1 + blockSize;
        // NETSCAPE2.0 and the near-identical ANIMEXTS1.0 both carry loop counts.
        if (identifier === "NETSCAPE2.0" || identifier === "ANIMEXTS1.0") {
          if (dataStart + 4 <= bytes.length && bytes[dataStart] >= 3 && bytes[dataStart + 1] === 1) {
            loopCount = readShort(bytes, dataStart + 2);
          }
        }
        cursor = skipSubBlocks(bytes, dataStart);
      } else if (label === COMMENT) {
        const [text, next] = readSubBlockText(bytes, cursor);
        comments.push(text);
        cursor = next;
      } else if (label === PLAIN_TEXT) {
        need(bytes, cursor, 1 + bytes[cursor], "plain text extension");
        cursor = skipSubBlocks(bytes, cursor + 1 + bytes[cursor]);
        // A Plain Text Extension is a Graphic Rendering Block, so a preceding
        // Graphics Control Extension applies here rather than to a later image.
        clearPendingControl();
      } else {
        cursor = skipSubBlocks(bytes, cursor);
      }

      offset = cursor;
      continue;
    }

    if (marker !== IMAGE_DESCRIPTOR) {
      throw new GifError(`Unexpected block marker 0x${marker.toString(16)}`, offset);
    }

    need(bytes, offset, 10, "image descriptor");
    const left = readShort(bytes, offset + 1);
    const top = readShort(bytes, offset + 3);
    const frameWidth = readShort(bytes, offset + 5);
    const frameHeight = readShort(bytes, offset + 7);
    const framePacked = bytes[offset + 9];

    // Every limit that bounds an allocation is checked here, while parsing,
    // so nothing has been decoded or allocated for the file yet.
    if (frames.length >= limits.maxFrames) {
      throw limitError("Frame count", frames.length + 1, limits.maxFrames, offset);
    }
    const framePixels = pixelsOf(frameWidth, frameHeight);
    if (framePixels > limits.maxFramePixels) {
      throw limitError("Frame pixel count", framePixels, limits.maxFramePixels, offset);
    }
    totalPixels += framePixels;
    if (totalPixels > limits.maxTotalPixels) {
      throw limitError("Total frame pixel count", totalPixels, limits.maxTotalPixels, offset);
    }
    let cursor = offset + 10;

    let colorTable = globalColorTable;
    const hasLocalColorTable = (framePacked & 0x80) !== 0;
    if (hasLocalColorTable) {
      const size = 3 * (1 << ((framePacked & 0x07) + 1));
      if (cursor + size > bytes.length) throw new GifError("Truncated local color table", cursor);
      colorTable = bytes.subarray(cursor, cursor + size);
      cursor += size;
    }

    need(bytes, cursor, 1, "image data");
    const lzwMinCodeSize = bytes[cursor++];
    if (lzwMinCodeSize < MIN_LZW_CODE_SIZE || lzwMinCodeSize > MAX_LZW_CODE_SIZE) {
      throw new GifError(
        `Invalid LZW minimum code size ${lzwMinCodeSize}, expected ${MIN_LZW_CODE_SIZE} to ${MAX_LZW_CODE_SIZE}`,
        cursor - 1,
      );
    }

    // Record where each sub-block's payload lives instead of copying it now, so
    // that a caller who never decodes this frame never pays for it.
    const dataStart = cursor;
    const ranges: number[] = [];
    let dataLength = 0;
    let terminated = false;
    while (cursor < bytes.length) {
      const size = bytes[cursor];
      if (size === 0) {
        cursor += 1;
        terminated = true;
        break;
      }
      const start = cursor + 1;
      let end = start + size;
      if (end > bytes.length) {
        // The file stops inside this sub-block: keep what is there.
        if (!allowTruncated) throw new GifError("Truncated image data sub-block", cursor);
        end = bytes.length;
      }
      if (end > start) {
        ranges.push(start, end);
        dataLength += end - start;
      }
      cursor = end;
    }
    if (!terminated && !allowTruncated) {
      throw new GifError("Image data ends without its terminating sub-block", cursor);
    }

    frames.push({
      left,
      top,
      width: frameWidth,
      height: frameHeight,
      interlaced: (framePacked & 0x40) !== 0,
      colorTable,
      hasLocalColorTable,
      transparentIndex: hasPendingControl ? transparentIndex : -1,
      delay: hasPendingControl ? delay : 0,
      disposal: hasPendingControl ? disposal : 0,
      userInput: hasPendingControl ? userInput : false,
      lzwMinCodeSize,
      dataStart,
      dataRanges: Int32Array.from(ranges),
      dataLength,
      truncated: !terminated,
    });

    clearPendingControl();
    offset = cursor;
  }

  if (truncated && !allowTruncated) {
    throw new GifError("File ends before its trailer", offset);
  }

  return {
    bytes,
    version,
    width,
    height,
    globalColorTable,
    backgroundColorIndex,
    loopCount,
    frames,
    comments,
    truncated,
  };
}

/**
 * Joins a frame's LZW sub-blocks into one contiguous view. A frame small enough
 * to fit in a single sub-block is returned as a view with no copy at all.
 */
export function collectFrameData(bytes: Uint8Array, frame: RawFrame): Uint8Array {
  const ranges = frame.dataRanges;
  if (ranges.length === 0) return new Uint8Array(0);
  if (ranges.length === 2) return bytes.subarray(ranges[0], ranges[1]);
  const out = new Uint8Array(frame.dataLength);
  let offset = 0;
  for (let i = 0; i < ranges.length; i += 2) {
    out.set(bytes.subarray(ranges[i], ranges[i + 1]), offset);
    offset += ranges[i + 1] - ranges[i];
  }
  return out;
}
