import { lzwEncode } from "../src/encode/lzw.js";

/** Deterministic PRNG so failures are reproducible. */
export function makeRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state / 0x100000000;
  };
}

/** A frame of smooth gradients plus a moving block, all fully opaque. */
export function gradientFrame(width: number, height: number, phase: number): Uint8ClampedArray {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = (y * width + x) * 4;
      rgba[p] = (x * 255) / width;
      rgba[p + 1] = (y * 255) / height;
      rgba[p + 2] = ((x + y + phase * 8) * 255) / (width + height);
      rgba[p + 3] = 255;
    }
  }
  const size = Math.max(2, Math.min(width, height) >> 2);
  const originX = (phase * 3) % Math.max(1, width - size);
  const originY = (phase * 2) % Math.max(1, height - size);
  for (let y = originY; y < originY + size; y++) {
    for (let x = originX; x < originX + size; x++) {
      const p = (y * width + x) * 4;
      rgba[p] = 255;
      rgba[p + 1] = 0;
      rgba[p + 2] = 0;
      rgba[p + 3] = 255;
    }
  }
  return rgba;
}

/** A frame using only `colorCount` exact colors, so encoding can be lossless. */
export function flatFrame(
  width: number,
  height: number,
  colorCount: number,
  seed = 1,
): { rgba: Uint8ClampedArray; colors: number[][] } {
  const random = makeRandom(seed);
  const colors: number[][] = [];
  const seen = new Set<number>();
  // Colors sit on a coarse grid and never share a 5-bit histogram bin, so a
  // quantizer with room to spare has to reproduce them exactly.
  while (colors.length < colorCount) {
    const r = Math.floor(random() * 32);
    const g = Math.floor(random() * 32);
    const b = Math.floor(random() * 32);
    const key = (r << 10) | (g << 5) | b;
    if (seen.has(key)) continue;
    seen.add(key);
    colors.push([r * 8 + 4, g * 8 + 4, b * 8 + 4]);
  }
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const color = colors[Math.floor(random() * colorCount)];
    rgba[i * 4] = color[0];
    rgba[i * 4 + 1] = color[1];
    rgba[i * 4 + 2] = color[2];
    rgba[i * 4 + 3] = 255;
  }
  return { rgba, colors };
}

/**
 * Writes a single-image GIF by hand, so the decoder can be tested against byte
 * layouts our own encoder never produces — interlacing above all.
 */
export function buildRawGif(options: {
  width: number;
  height: number;
  palette: number[][];
  indices: Uint8Array;
  interlaced?: boolean;
  transparentIndex?: number;
}): Uint8Array {
  const { width, height, palette, indices } = options;
  const bytes: number[] = [];
  const push = (...values: number[]) => bytes.push(...values);
  const short = (value: number) => push(value & 0xff, (value >> 8) & 0xff);

  let tableSize = 2;
  while (tableSize < palette.length) tableSize <<= 1;
  const depth = Math.log2(tableSize) - 1;

  for (const char of "GIF89a") push(char.charCodeAt(0));
  short(width);
  short(height);
  push(0x80 | 0x70 | depth, 0, 0);
  for (let i = 0; i < tableSize; i++) {
    const color = palette[i] ?? [0, 0, 0];
    push(color[0], color[1], color[2]);
  }

  if (options.transparentIndex !== undefined) {
    push(0x21, 0xf9, 0x04, 0x01);
    short(10);
    push(options.transparentIndex, 0);
  }

  push(0x2c);
  short(0);
  short(0);
  short(width);
  short(height);
  push(options.interlaced ? 0x40 : 0x00);

  const minCodeSize = Math.max(2, Math.log2(tableSize));
  push(minCodeSize);
  const compressed = lzwEncode(minCodeSize, indices);
  for (let offset = 0; offset < compressed.length; offset += 255) {
    const chunk = compressed.subarray(offset, offset + 255);
    push(chunk.length, ...chunk);
  }
  push(0, 0x3b);

  return Uint8Array.from(bytes);
}

/** Reorders rows into GIF's four interlace passes. */
export function interlaceRows(indices: Uint8Array, width: number, height: number): Uint8Array {
  const out = new Uint8Array(indices.length);
  const offsets = [0, 4, 2, 1];
  const steps = [8, 8, 4, 2];
  let target = 0;
  for (let pass = 0; pass < 4; pass++) {
    for (let y = offsets[pass]; y < height; y += steps[pass]) {
      out.set(indices.subarray(y * width, (y + 1) * width), target);
      target += width;
    }
  }
  return out;
}
