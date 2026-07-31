import { describe, expect, it } from "vitest";
import { lzwDecode } from "../src/decode/lzw.js";
import { lzwEncode } from "../src/encode/lzw.js";
import { makeRandom } from "./helpers.js";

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

  it("stops cleanly on truncated input instead of throwing", () => {
    const pixels = new Uint8Array(5000).fill(7);
    const encoded = lzwEncode(8, pixels);
    const decoded = lzwDecode(8, encoded.subarray(0, 4), pixels.length);
    expect(decoded.length).toBe(pixels.length);
  });
});
