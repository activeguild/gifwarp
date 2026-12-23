const MAX_CODES = 4096;

// The dictionary is the same shape for every frame, so keep one set of scratch
// arrays around rather than allocating 12KB per frame.
const prefix = new Uint16Array(MAX_CODES);
const suffix = new Uint8Array(MAX_CODES);
const pixelStack = new Uint8Array(MAX_CODES + 1);

const entryStart = new Int32Array(MAX_CODES);
const entryLength = new Int32Array(MAX_CODES);

/**
 * Copy-based variant: emits each dictionary entry as one run already present
 * in the output, instead of walking its prefix chain into a stack.
 *
 * Exported for tests only, so both paths can be checked against each other;
 * {@link lzwDecode} picks between them.
 */
export function lzwDecodeCopy(
  minCodeSize: number,
  data: Uint8Array,
  pixelCount: number,
  dst: Uint8Array,
): Uint8Array {
  const clearCode = 1 << minCodeSize;
  const endCode = clearCode + 1;
  let codeSize = minCodeSize + 1;
  let codeMask = (1 << codeSize) - 1;
  let available = clearCode + 2;
  let datum = 0;
  let bits = 0;
  let readPos = 0;
  let writePos = 0;
  let prevStart = -1;
  let prevLength = 0;
  const dataLength = data.length;

  outer: while (writePos < pixelCount) {
    while (bits < codeSize) {
      if (readPos >= dataLength) break outer;
      datum |= data[readPos++] << bits;
      bits += 8;
    }
    const code = datum & codeMask;
    datum >>= codeSize;
    bits -= codeSize;

    if (code === endCode) break;
    if (code === clearCode) {
      codeSize = minCodeSize + 1;
      codeMask = (1 << codeSize) - 1;
      available = clearCode + 2;
      prevStart = -1;
      continue;
    }

    const start = writePos;
    let length: number;
    if (code < clearCode) {
      dst[writePos++] = code;
      length = 1;
    } else if (code < available) {
      length = entryLength[code];
      const from = entryStart[code];
      if (writePos + length > pixelCount) length = pixelCount - writePos;
      if (length < 16) {
        for (let i = 0; i < length; i++) dst[writePos + i] = dst[from + i];
      } else {
        dst.copyWithin(writePos, from, from + length);
      }
      writePos += length;
    } else if (prevStart >= 0) {
      length = prevLength + 1;
      if (writePos + length > pixelCount) length = pixelCount - writePos;
      const copy = Math.min(length, prevLength);
      if (copy < 16) {
        for (let i = 0; i < copy; i++) dst[writePos + i] = dst[prevStart + i];
      } else {
        dst.copyWithin(writePos, prevStart, prevStart + copy);
      }
      if (copy < length) dst[writePos + copy] = dst[prevStart];
      writePos += length;
    } else {
      break;
    }

    if (prevStart >= 0 && available < MAX_CODES) {
      entryStart[available] = prevStart;
      entryLength[available] = prevLength + 1;
      available++;
      if ((available & codeMask) === 0 && available < MAX_CODES) {
        codeSize++;
        codeMask += available;
      }
    }
    prevStart = start;
    prevLength = length;
  }
  // A reused buffer still holds the last frame past the point we reached.
  if (writePos < pixelCount) dst.fill(0, writePos, pixelCount);
  return dst;
}

/**
 * Decompresses one frame's LZW stream into palette indices.
 *
 * Everything here is a typed array and the bit accumulator is refilled by an
 * inner loop instead of restarting the outer one per byte, which is what makes
 * this several times faster than the usual `new Array(n)` implementations.
 *
 * A truncated or corrupt stream stops decoding early and leaves the rest of
 * `out` zeroed rather than throwing — partial frames are common in the wild.
 *
 * @param minCodeSize Initial code width in bits, from the image block.
 * @param data The frame's concatenated LZW sub-block payload.
 * @param pixelCount `width * height` of the frame.
 * @param out Optional destination of at least `pixelCount` bytes.
 */
export function lzwDecode(
  minCodeSize: number,
  data: Uint8Array,
  pixelCount: number,
  out?: Uint8Array,
): Uint8Array {
  const dst = out && out.length >= pixelCount ? out : new Uint8Array(pixelCount);
  if (data.length > 0 && pixelCount / data.length >= 2) {
    return lzwDecodeCopy(minCodeSize, data, pixelCount, dst);
  }

  const clearCode = 1 << minCodeSize;
  const endCode = clearCode + 1;

  for (let code = 0; code < clearCode; code++) {
    prefix[code] = 0;
    suffix[code] = code;
  }

  let codeSize = minCodeSize + 1;
  let codeMask = (1 << codeSize) - 1;
  let available = clearCode + 2;
  let oldCode = -1;
  let first = 0;

  let datum = 0;
  let bits = 0;
  let top = 0;
  let readPos = 0;
  let writePos = 0;
  const dataLength = data.length;

  outer: while (writePos < pixelCount) {
    // Refill the accumulator to at least one whole code.
    while (bits < codeSize) {
      if (readPos >= dataLength) break outer;
      datum |= data[readPos++] << bits;
      bits += 8;
    }
    let code = datum & codeMask;
    datum >>= codeSize;
    bits -= codeSize;

    if (code === endCode) break;

    if (code === clearCode) {
      codeSize = minCodeSize + 1;
      codeMask = (1 << codeSize) - 1;
      available = clearCode + 2;
      oldCode = -1;
      continue;
    }

    if (oldCode === -1) {
      if (code >= clearCode) break;
      dst[writePos++] = suffix[code];
      oldCode = code;
      first = code;
      continue;
    }

    const inCode = code;
    if (code >= available) {
      // The classic KwKwK case: the code is the one we are about to define.
      pixelStack[top++] = first;
      code = oldCode;
    }

    while (code >= clearCode) {
      if (code >= MAX_CODES || top >= MAX_CODES) break outer;
      pixelStack[top++] = suffix[code];
      code = prefix[code];
    }

    first = suffix[code];
    pixelStack[top++] = first;

    if (available < MAX_CODES) {
      prefix[available] = oldCode;
      suffix[available] = first;
      available++;
      if ((available & codeMask) === 0 && available < MAX_CODES) {
        codeSize++;
        codeMask += available;
      }
    }
    oldCode = inCode;

    // Unwind the whole run in one go; the stack is LIFO so this reverses it.
    let remaining = top;
    if (writePos + remaining > pixelCount) remaining = pixelCount - writePos;
    for (let i = 0; i < remaining; i++) dst[writePos++] = pixelStack[--top];
    top = 0;
  }

  // A reused buffer still holds the last frame past the point we reached.
  if (writePos < pixelCount) dst.fill(0, writePos, pixelCount);
  return dst;
}
