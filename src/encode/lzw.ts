const HASH_SIZE = 5003; // 80% occupancy of the 4096 code space, prime.
const MAX_BITS = 12;
const MAX_MAX_CODE = 1 << MAX_BITS;

const hashTable = new Int32Array(HASH_SIZE);
const codeTable = new Int32Array(HASH_SIZE);

/**
 * Compresses palette indices into a GIF LZW code stream.
 *
 * The result is the raw code stream; splitting it into 255-byte sub-blocks is
 * the caller's job.
 *
 * @param minCodeSize Initial code width in bits, at least 2.
 * @param pixels One palette index per pixel, row major.
 */
export function lzwEncode(minCodeSize: number, pixels: Uint8Array): Uint8Array {
  const clearCode = 1 << minCodeSize;
  const eofCode = clearCode + 1;

  let bitCount = minCodeSize + 1;
  let maxCode = (1 << bitCount) - 1;
  let freeEntry = clearCode + 2;
  let clearPending = false;

  // Compressed output is almost always far smaller than the input, but a
  // pathological stream can exceed it slightly; the buffer grows if needed.
  let out = new Uint8Array(Math.max(512, pixels.length >> 1));
  let outLength = 0;
  let accumulator = 0;
  let accumulatorBits = 0;

  const push = (byte: number): void => {
    if (outLength === out.length) {
      const next = new Uint8Array(out.length * 2);
      next.set(out);
      out = next;
    }
    out[outLength++] = byte;
  };

  const output = (code: number): void => {
    accumulator |= code << accumulatorBits;
    accumulatorBits += bitCount;
    while (accumulatorBits >= 8) {
      push(accumulator & 0xff);
      accumulator >>>= 8;
      accumulatorBits -= 8;
    }
    // Widen the code size once the next entry would not fit, matching the
    // decoder's rule exactly.
    if (freeEntry > maxCode || clearPending) {
      if (clearPending) {
        bitCount = minCodeSize + 1;
        maxCode = (1 << bitCount) - 1;
        clearPending = false;
      } else {
        bitCount++;
        maxCode = bitCount === MAX_BITS ? MAX_MAX_CODE : (1 << bitCount) - 1;
      }
    }
  };

  hashTable.fill(-1);
  output(clearCode);

  if (pixels.length === 0) {
    output(eofCode);
  } else {
    let entry = pixels[0];

    for (let i = 1; i < pixels.length; i++) {
      const pixel = pixels[i];
      const fcode = (pixel << MAX_BITS) + entry;
      let slot = (pixel << (MAX_BITS - 8)) ^ entry;

      if (hashTable[slot] === fcode) {
        entry = codeTable[slot];
        continue;
      }

      let matched = false;
      if (hashTable[slot] >= 0) {
        // Open addressing with a secondary probe, as in the original compress.
        let step = slot === 0 ? 1 : HASH_SIZE - slot;
        for (;;) {
          slot -= step;
          if (slot < 0) slot += HASH_SIZE;
          if (hashTable[slot] === fcode) {
            entry = codeTable[slot];
            matched = true;
            break;
          }
          if (hashTable[slot] < 0) break;
        }
      }
      if (matched) continue;

      output(entry);
      entry = pixel;

      if (freeEntry < MAX_MAX_CODE) {
        codeTable[slot] = freeEntry++;
        hashTable[slot] = fcode;
      } else {
        hashTable.fill(-1);
        freeEntry = clearCode + 2;
        clearPending = true;
        output(clearCode);
      }
    }

    output(entry);
    output(eofCode);
  }

  if (accumulatorBits > 0) push(accumulator & 0xff);
  return out.subarray(0, outLength);
}
