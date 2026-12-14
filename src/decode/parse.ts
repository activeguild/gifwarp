import { GifError } from "../internal/errors.js";
import type { DisposalMethod, ParsedGif, RawFrame } from "../types.js";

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

/**
 * Walks the sub-block chain starting at `offset` and returns the offset just
 * past its terminating zero byte. The chain itself is not copied.
 */
function skipSubBlocks(bytes: Uint8Array, offset: number): number {
  while (offset < bytes.length) {
    const size = bytes[offset];
    if (size === 0) return offset + 1;
    offset += size + 1;
  }
  throw new GifError("Unterminated sub-block chain", offset);
}

function readSubBlockText(bytes: Uint8Array, offset: number): [string, number] {
  let text = "";
  while (offset < bytes.length) {
    const size = bytes[offset];
    if (size === 0) return [text, offset + 1];
    const end = offset + 1 + size;
    for (let i = offset + 1; i < end; i++) text += String.fromCharCode(bytes[i]);
    offset = end;
  }
  throw new GifError("Unterminated sub-block chain", offset);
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
 * @throws {GifError} when the header is missing or a block is truncated.
 */
export function parseGif(source: ArrayBuffer | Uint8Array | Uint8ClampedArray): ParsedGif {
  const bytes = toBytes(source);

  if (bytes.length < 13) throw new GifError("Buffer is too small to be a GIF");
  if (bytes[0] !== 0x47 || bytes[1] !== 0x49 || bytes[2] !== 0x46) {
    throw new GifError("Missing GIF signature");
  }

  const version = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5]);
  const width = readShort(bytes, 6);
  const height = readShort(bytes, 8);
  const packed = bytes[10];
  const backgroundColorIndex = bytes[11];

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

  while (offset < bytes.length) {
    const marker = bytes[offset];

    if (marker === TRAILER) break;

    if (marker === EXTENSION) {
      const label = bytes[offset + 1];
      let cursor = offset + 2;

      if (label === GRAPHICS_CONTROL) {
        const blockSize = bytes[cursor];
        const flags = bytes[cursor + 1];
        disposal = ((flags >> 2) & 0x07) as DisposalMethod;
        userInput = (flags & 0x02) !== 0;
        delay = readShort(bytes, cursor + 2) * 10;
        transparentIndex = flags & 0x01 ? bytes[cursor + 4] : -1;
        hasPendingControl = true;
        cursor = skipSubBlocks(bytes, cursor + 1 + blockSize);
      } else if (label === APPLICATION) {
        const blockSize = bytes[cursor];
        let identifier = "";
        for (let i = cursor + 1; i < cursor + 1 + blockSize && i < bytes.length; i++) {
          identifier += String.fromCharCode(bytes[i]);
        }
        const dataStart = cursor + 1 + blockSize;
        // NETSCAPE2.0 and the near-identical ANIMEXTS1.0 both carry loop counts.
        if (identifier === "NETSCAPE2.0" || identifier === "ANIMEXTS1.0") {
          if (bytes[dataStart] >= 3 && bytes[dataStart + 1] === 1) {
            loopCount = readShort(bytes, dataStart + 2);
          }
        }
        cursor = skipSubBlocks(bytes, dataStart);
      } else if (label === COMMENT) {
        const [text, next] = readSubBlockText(bytes, cursor);
        comments.push(text);
        cursor = next;
      } else if (label === PLAIN_TEXT) {
        cursor = skipSubBlocks(bytes, cursor + 1 + bytes[cursor]);
      } else {
        cursor = skipSubBlocks(bytes, cursor);
      }

      offset = cursor;
      continue;
    }

    if (marker !== IMAGE_DESCRIPTOR) {
      throw new GifError(`Unexpected block marker 0x${marker.toString(16)}`, offset);
    }

    const left = readShort(bytes, offset + 1);
    const top = readShort(bytes, offset + 3);
    const frameWidth = readShort(bytes, offset + 5);
    const frameHeight = readShort(bytes, offset + 7);
    const framePacked = bytes[offset + 9];
    let cursor = offset + 10;

    let colorTable = globalColorTable;
    const hasLocalColorTable = (framePacked & 0x80) !== 0;
    if (hasLocalColorTable) {
      const size = 3 * (1 << ((framePacked & 0x07) + 1));
      if (cursor + size > bytes.length) throw new GifError("Truncated local color table", cursor);
      colorTable = bytes.subarray(cursor, cursor + size);
      cursor += size;
    }

    const lzwMinCodeSize = bytes[cursor++];
    if (lzwMinCodeSize < 2 || lzwMinCodeSize > 11) {
      throw new GifError(`Invalid LZW minimum code size ${lzwMinCodeSize}`, cursor - 1);
    }

    // Record where each sub-block's payload lives instead of copying it now, so
    // that a caller who never decodes this frame never pays for it.
    const dataStart = cursor;
    const ranges: number[] = [];
    let dataLength = 0;
    while (cursor < bytes.length) {
      const size = bytes[cursor];
      if (size === 0) {
        cursor += 1;
        break;
      }
      const start = cursor + 1;
      const end = start + size;
      if (end > bytes.length) throw new GifError("Truncated image data sub-block", cursor);
      ranges.push(start, end);
      dataLength += size;
      cursor = end;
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
    });

    delay = 0;
    disposal = 0;
    transparentIndex = -1;
    userInput = false;
    hasPendingControl = false;
    offset = cursor;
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
  };
}

/**
 * Joins a frame's LZW sub-blocks into one contiguous view. A frame small enough
 * to fit in a single sub-block is returned as a view with no copy at all.
 */
export function collectFrameData(bytes: Uint8Array, frame: RawFrame): Uint8Array {
  const ranges = frame.dataRanges;
  if (ranges.length === 2) return bytes.subarray(ranges[0], ranges[1]);
  const out = new Uint8Array(frame.dataLength);
  let offset = 0;
  for (let i = 0; i < ranges.length; i += 2) {
    out.set(bytes.subarray(ranges[i], ranges[i + 1]), offset);
    offset += ranges[i + 1] - ranges[i];
  }
  return out;
}
