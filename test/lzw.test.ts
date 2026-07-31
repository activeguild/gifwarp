import { describe, expect, it } from "vitest";
import { lzwDecode, lzwDecodeCopy } from "../src/decode/lzw.js";
import { lzwEncode } from "../src/encode/lzw.js";
import { makeRandom } from "./helpers.js";

/**
 * Data spanning the range of compressibility the decoder dispatches on, so
 * both the stack-based and the copy-based path get exercised deliberately
 * rather than by whatever the other tests happen to compress to.
 */
function corpus(): Array<{ name: string; pixels: Uint8Array; minCodeSize: number }> {
  const random = makeRandom(20260731);
  const cases: Array<{ name: string; pixels: Uint8Array; minCodeSize: number }> = [];

  for (const minCodeSize of [2, 4, 8]) {
    const colors = 1 << minCodeSize;

    const flat = new Uint8Array(30000).fill(colors - 1);
    cases.push({ name: `flat/${minCodeSize}`, pixels: flat, minCodeSize });

    const runs = new Uint8Array(30000);
    for (let i = 0; i < runs.length; ) {
      const value = Math.floor(random() * colors);
      const length = 1 + Math.floor(random() * 40);
      for (let j = 0; j < length && i < runs.length; j++, i++) runs[i] = value;
    }
    cases.push({ name: `runs/${minCodeSize}`, pixels: runs, minCodeSize });

    const noise = new Uint8Array(30000);
    for (let i = 0; i < noise.length; i++) noise[i] = Math.floor(random() * colors);
    cases.push({ name: `noise/${minCodeSize}`, pixels: noise, minCodeSize });

    // Long enough to run past 4096 codes and force a mid-stream table reset.
    const long = new Uint8Array(300000);
    for (let i = 0; i < long.length; i++) {
      long[i] = i < long.length / 3 ? Math.floor(random() * colors) : (i >> 4) % colors;
    }
    cases.push({ name: `long/${minCodeSize}`, pixels: long, minCodeSize });
  }
  return cases;
}

describe("lzw", () => {
  it("round-trips random data at every legal code size", () => {
    for (let minCodeSize = 2; minCodeSize <= 8; minCodeSize++) {
      const colors = 1 << minCodeSize;
      const random = makeRandom(minCodeSize * 7919 + 1);
      const pixels = new Uint8Array(20000);
      for (let i = 0; i < pixels.length; i++) pixels[i] = Math.floor(random() * colors);

      const decoded = lzwDecode(minCodeSize, lzwEncode(minCodeSize, pixels), pixels.length);
      expect(decoded).toEqual(pixels);
    }
  });

  it("round-trips highly repetitive data that forces dictionary resets", () => {
    // Incompressible-then-repetitive data pushes past 4096 codes and exercises
    // the mid-stream clear that most fuzz cases never reach.
    const random = makeRandom(4242);
    const pixels = new Uint8Array(400000);
    for (let i = 0; i < pixels.length; i++) {
      pixels[i] = i < pixels.length / 2 ? Math.floor(random() * 256) : (i >> 3) & 0xff;
    }
    const decoded = lzwDecode(8, lzwEncode(8, pixels), pixels.length);
    expect(decoded).toEqual(pixels);
  });

  it("round-trips runs of a single value", () => {
    const pixels = new Uint8Array(70000).fill(3);
    const encoded = lzwEncode(4, pixels);
    expect(encoded.length).toBeLessThan(pixels.length / 10);
    expect(lzwDecode(4, encoded, pixels.length)).toEqual(pixels);
  });

  it("round-trips a single pixel and an empty frame", () => {
    expect(lzwDecode(2, lzwEncode(2, Uint8Array.of(2)), 1)).toEqual(Uint8Array.of(2));
    expect(lzwDecode(2, lzwEncode(2, new Uint8Array(0)), 0)).toEqual(new Uint8Array(0));
  });

  it("decodes identically down both dispatch paths", () => {
    // lzwDecode picks a path by compression ratio, so each implementation is
    // also driven directly: otherwise half of this corpus would only ever
    // reach one of them.
    let sawCopy = false;
    let sawStack = false;

    for (const { name, pixels, minCodeSize } of corpus()) {
      const encoded = lzwEncode(minCodeSize, pixels);
      const ratio = pixels.length / encoded.length;
      if (ratio >= 2) sawCopy = true;
      else sawStack = true;

      expect(Array.from(lzwDecode(minCodeSize, encoded, pixels.length)), name).toEqual(
        Array.from(pixels),
      );
      expect(
        Array.from(lzwDecodeCopy(minCodeSize, encoded, pixels.length, new Uint8Array(pixels.length))),
        name,
      ).toEqual(Array.from(pixels));
    }

    expect(sawCopy, "corpus should include well-compressed cases").toBe(true);
    expect(sawStack, "corpus should include incompressible cases").toBe(true);
  });

  it("keeps the copy-based path honest on a partially decodable stream", () => {
    const pixels = new Uint8Array(50000);
    for (let i = 0; i < pixels.length; i++) pixels[i] = (i >> 5) & 0x0f;
    const encoded = lzwEncode(4, pixels);

    for (const cut of [1, 5, 40, encoded.length >> 1]) {
      const truncated = encoded.subarray(0, cut);
      const viaStack = lzwDecode(4, truncated, pixels.length);
      const viaCopy = lzwDecodeCopy(4, truncated, pixels.length, new Uint8Array(pixels.length));
      expect(Array.from(viaCopy), `cut ${cut}`).toEqual(Array.from(viaStack));
    }
  });

  it("stops cleanly on truncated input instead of throwing", () => {
    const pixels = new Uint8Array(5000).fill(7);
    const encoded = lzwEncode(8, pixels);
    const decoded = lzwDecode(8, encoded.subarray(0, 4), pixels.length);
    expect(decoded.length).toBe(pixels.length);
  });
});
