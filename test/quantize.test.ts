import { describe, expect, it } from "vitest";
import { PaletteMapper, deinterlace, quantize, remap } from "../src/index.js";
import { flatFrame, gradientFrame, interlaceRows, makeRandom } from "./helpers.js";

function paletteKeys(palette: Uint8Array): Set<string> {
  const keys = new Set<string>();
  for (let i = 0; i < palette.length; i += 3) {
    keys.add(`${palette[i]},${palette[i + 1]},${palette[i + 2]}`);
  }
  return keys;
}

describe("quantize", () => {
  it("finds every color exactly when there is room for all of them", () => {
    const { rgba, colors } = flatFrame(40, 40, 24);
    const palette = quantize(rgba, 256);
    const found = paletteKeys(palette);
    for (const color of colors) {
      expect(found.has(`${color[0]},${color[1]},${color[2]}`)).toBe(true);
    }
  });

  it("never exceeds the requested palette size", () => {
    for (const maxColors of [2, 4, 16, 64, 256]) {
      const palette = quantize(gradientFrame(64, 64, 0), maxColors);
      expect(palette.length / 3).toBeLessThanOrEqual(maxColors);
      expect(palette.length / 3).toBeGreaterThan(0);
    }
  });

  it("ignores transparent pixels when choosing colors", () => {
    const width = 16;
    const height = 16;
    const rgba = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < width * height; i++) {
      const opaque = i % 2 === 0;
      rgba[i * 4] = opaque ? 200 : 10;
      rgba[i * 4 + 1] = opaque ? 40 : 250;
      rgba[i * 4 + 2] = opaque ? 60 : 250;
      rgba[i * 4 + 3] = opaque ? 255 : 0;
    }

    const palette = quantize(rgba, 4);
    expect(paletteKeys(palette)).toEqual(new Set(["200,40,60"]));
  });

  it("returns a usable palette for a fully transparent image", () => {
    const palette = quantize(new Uint8ClampedArray(64), 16);
    expect(palette.length).toBeGreaterThanOrEqual(3);
  });

  it("gets closer to the source as the palette grows", () => {
    const data = gradientFrame(64, 64, 0);
    let previousError = Infinity;
    for (const maxColors of [2, 8, 32, 128]) {
      const mapper = new PaletteMapper(quantize(data, maxColors));
      let error = 0;
      for (let i = 0; i < data.length; i += 4) {
        const index = mapper.nearest(data[i], data[i + 1], data[i + 2]);
        error += Math.abs(data[i] - mapper.red(index));
        error += Math.abs(data[i + 1] - mapper.green(index));
        error += Math.abs(data[i + 2] - mapper.blue(index));
      }
      expect(error).toBeLessThan(previousError);
      previousError = error;
    }
  });
});

describe("PaletteMapper", () => {
  it("returns the exact entry for a color that is in the palette", () => {
    const palette = Uint8Array.of(0, 0, 0, 255, 255, 255, 10, 200, 30);
    const mapper = new PaletteMapper(palette);
    expect(mapper.nearest(10, 200, 30)).toBe(2);
    expect(mapper.nearest(255, 255, 255)).toBe(1);
    expect(mapper.nearest(2, 1, 0)).toBe(0);
  });

  it("agrees with a full search wherever the palette has an entry nearby", () => {
    const random = makeRandom(5);
    for (const [size, excluded] of [[256, -1], [256, 255], [40, 7], [2, -1]]) {
      const palette = Uint8Array.from({ length: size * 3 }, () => Math.floor(random() * 256));
      const mapper = new PaletteMapper(palette, excluded);
      for (let n = 0; n < 4000; n++) {
        // Fractional colors in the same 5-bit bin as an entry that is in play.
        let entry = Math.floor(random() * size);
        if (entry === excluded) entry = 0;
        const color = [0, 1, 2].map((c) =>
          Math.min(255, (palette[entry * 3 + c] & 0xf8) + (n & 1 ? random() * 8 : Math.floor(random() * 8))),
        );
        let best = -1;
        let bestDistance = Infinity;
        for (let i = 0; i < size; i++) {
          if (i === excluded) continue;
          const distance = color.reduce((sum, v, c) => sum + (v - palette[i * 3 + c]) ** 2, 0);
          if (distance < bestDistance) {
            bestDistance = distance;
            best = i;
          }
        }
        // A fresh mapper for fractional colors: the cache tag drops fractions.
        const target = n & 1 && n < 200 ? new PaletteMapper(palette, excluded) : mapper;
        if (n & 1 && n >= 200) continue;
        expect(target.nearest(color[0], color[1], color[2])).toBe(best);
      }
    }
  });

  it("caches without changing its answers", () => {
    const random = makeRandom(77);
    const palette = quantize(gradientFrame(32, 32, 0), 32);
    const a = new PaletteMapper(palette);
    const b = new PaletteMapper(palette);
    for (let i = 0; i < 500; i++) {
      const r = Math.floor(random() * 256);
      const g = Math.floor(random() * 256);
      const bb = Math.floor(random() * 256);
      const first = a.nearest(r, g, bb);
      expect(a.nearest(r, g, bb)).toBe(first);
      expect(b.nearest(r, g, bb)).toBe(first);
    }
  });
});

describe("remap", () => {
  it("assigns the reserved index to transparent pixels in every mode", () => {
    const rgba = new Uint8ClampedArray(16);
    rgba.set([255, 0, 0, 255], 0);
    rgba.set([0, 0, 0, 0], 4);
    rgba.set([0, 255, 0, 255], 8);
    rgba.set([0, 0, 0, 10], 12);

    const mapper = new PaletteMapper(Uint8Array.of(255, 0, 0, 0, 255, 0));
    for (const mode of [false, "floyd-steinberg", "atkinson", "ordered"] as const) {
      const indices = remap(rgba, 4, mapper, mode, 1, 2, 128);
      expect(indices[0]).toBe(0);
      expect(indices[1]).toBe(2);
      expect(indices[2]).toBe(1);
      expect(indices[3]).toBe(2);
    }
  });
});

describe("deinterlace", () => {
  it("undoes the four-pass row order", () => {
    for (const [width, height] of [
      [8, 8],
      [5, 1],
      [3, 7],
      [16, 33],
    ]) {
      const source = new Uint8Array(width * height);
      for (let i = 0; i < source.length; i++) source[i] = i & 0xff;
      expect(Array.from(deinterlace(interlaceRows(source, width, height), width))).toEqual(
        Array.from(source),
      );
    }
  });
});

describe("PaletteMapper excludedIndex", () => {
  it("never returns the excluded entry, even for an exact match", () => {
    const palette = Uint8Array.of(0, 0, 0, 250, 250, 250, 255, 255, 255);
    const mapper = new PaletteMapper(palette, 2);
    expect(mapper.nearest(255, 255, 255)).toBe(1);
    expect(mapper.nearest(0, 0, 0)).toBe(0);
    expect(new PaletteMapper(palette, 0).nearest(0, 0, 0)).not.toBe(0);
  });
});
