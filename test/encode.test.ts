import { describe, expect, it } from "vitest";
import { decompressFrames, parseGIF } from "gifuct-js";
import {
  Disposal,
  GifEncoder,
  GifError,
  composeFrames,
  decodeFrames,
  encodeGif,
  parseGif,
  readGifInfo,
} from "../src/index.js";
import { flatFrame, gradientFrame, makeRandom } from "./helpers.js";

function shift(rgba: Uint8ClampedArray, width: number, height: number, dx: number) {
  const out = new Uint8ClampedArray(rgba.length);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const source = (y * width + ((x + dx + width) % width)) * 4;
      const target = (y * width + x) * 4;
      out[target] = rgba[source];
      out[target + 1] = rgba[source + 1];
      out[target + 2] = rgba[source + 2];
      out[target + 3] = rgba[source + 3];
    }
  }
  return out;
}

describe("encodeGif", () => {
  it("writes a file our own parser reads back with the right shape", () => {
    const { rgba } = flatFrame(24, 18, 12);
    const bytes = encodeGif({ width: 24, height: 18, frames: [{ data: rgba, delay: 50 }] });

    expect(String.fromCharCode(...bytes.subarray(0, 6))).toBe("GIF89a");
    expect(bytes[bytes.length - 1]).toBe(0x3b);

    const info = readGifInfo(bytes);
    expect(info.width).toBe(24);
    expect(info.height).toBe(18);
    expect(info.frameCount).toBe(1);
    expect(info.duration).toBe(50);
    expect(info.loopCount).toBe(0);
  });

  it("reproduces a limited-color image exactly", () => {
    const width = 40;
    const height = 30;
    const { rgba } = flatFrame(width, height, 64);
    const bytes = encodeGif({ width, height, frames: [{ data: rgba }] });

    const composed = composeFrames(bytes);
    expect(Array.from(composed[0].rgba)).toEqual(Array.from(rgba));
  });

  it("is lossless for colors that share a quantizer bin", () => {
    // Neighbouring colors land in the same 5-bit histogram bin, so this only
    // survives if the exact-palette path and the tagged lookup cache both hold.
    const width = 16;
    const height = 16;
    const data = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < width * height; i++) {
      data[i * 4] = i * 3;
      data[i * 4 + 1] = 255 - i * 3;
      data[i * 4 + 2] = 128 + (i % 5);
      data[i * 4 + 3] = 255;
    }

    const composed = composeFrames(encodeGif({ width, height, frames: [{ data }] }));
    expect(Array.from(composed[0].rgba)).toEqual(Array.from(data));
  });

  it("is read identically by gifuct-js", () => {
    const width = 32;
    const height = 32;
    const { rgba } = flatFrame(width, height, 32);
    const bytes = encodeGif({ width, height, frames: [{ data: rgba }] });

    const ours = decodeFrames(bytes)[0];
    const theirs = decompressFrames(parseGIF(bytes.buffer as ArrayBuffer), true)[0];

    expect(theirs.dims.width).toBe(width);
    expect(Array.from(ours.pixels)).toEqual(Array.from(theirs.pixels));
    expect(Array.from(ours.rgba!)).toEqual(Array.from(theirs.patch));
  });

  it("round-trips a multi-frame animation through composition", () => {
    const width = 48;
    const height = 32;
    const { rgba } = flatFrame(width, height, 40);
    const sources = [0, 3, 7, 11].map((dx) => shift(rgba, width, height, dx));
    const bytes = encodeGif({
      width,
      height,
      frames: sources.map((data) => ({ data, delay: 40 })),
    });

    const composed = composeFrames(bytes);
    expect(composed.length).toBe(sources.length);
    for (let i = 0; i < sources.length; i++) {
      expect(Array.from(composed[i].rgba)).toEqual(Array.from(sources[i]));
    }
  });

  it("shrinks later frames to the rectangle that changed", () => {
    const width = 64;
    const height = 64;
    const base = flatFrame(width, height, 16).rgba;
    const changed = base.slice();
    for (let y = 20; y < 24; y++) {
      for (let x = 30; x < 36; x++) {
        const p = (y * width + x) * 4;
        changed[p] = 1;
        changed[p + 1] = 2;
        changed[p + 2] = 3;
      }
    }

    const parsed = parseGif(
      encodeGif({ width, height, frames: [{ data: base }, { data: changed }] }),
    );
    expect(parsed.frames[0].width).toBe(width);
    expect(parsed.frames[1].left).toBe(30);
    expect(parsed.frames[1].top).toBe(20);
    expect(parsed.frames[1].width).toBe(6);
    expect(parsed.frames[1].height).toBe(4);
  });

  it("keeps the timing of a frame that did not change at all", () => {
    const { rgba } = flatFrame(20, 20, 8);
    const bytes = encodeGif({
      width: 20,
      height: 20,
      frames: [
        { data: rgba, delay: 100 },
        { data: rgba, delay: 250 },
      ],
    });

    const parsed = parseGif(bytes);
    expect(parsed.frames.length).toBe(2);
    expect(parsed.frames[1].width).toBe(1);
    expect(parsed.frames[1].delay).toBe(250);

    const composed = composeFrames(bytes);
    expect(Array.from(composed[1].rgba)).toEqual(Array.from(rgba));
  });

  it("preserves transparency across a whole animation", () => {
    const width = 24;
    const height = 24;
    const frames = [0, 1].map((phase) => {
      const { rgba } = flatFrame(width, height, 16, 5);
      for (let i = 0; i < width * height; i++) {
        if ((i + phase) % 4 === 0) {
          rgba[i * 4] = 0;
          rgba[i * 4 + 1] = 0;
          rgba[i * 4 + 2] = 0;
          rgba[i * 4 + 3] = 0;
        }
      }
      return rgba;
    });

    const bytes = encodeGif({ width, height, frames: frames.map((data) => ({ data })) });
    expect(readGifInfo(bytes).hasTransparency).toBe(true);

    const composed = composeFrames(bytes);
    for (let f = 0; f < frames.length; f++) {
      for (let i = 0; i < width * height; i++) {
        const expected = frames[f][i * 4 + 3] === 0 ? 0 : 255;
        expect(composed[f].rgba[i * 4 + 3]).toBe(expected);
        if (expected === 255) {
          expect(composed[f].rgba[i * 4]).toBe(frames[f][i * 4]);
          expect(composed[f].rgba[i * 4 + 1]).toBe(frames[f][i * 4 + 1]);
          expect(composed[f].rgba[i * 4 + 2]).toBe(frames[f][i * 4 + 2]);
        }
      }
    }
  });

  it("writes one global color table when asked", () => {
    const width = 32;
    const height = 32;
    const sources = [0, 1, 2].map((i) => gradientFrame(width, height, i));
    const bytes = encodeGif({
      width,
      height,
      palette: "global",
      frames: sources.map((data) => ({ data })),
    });

    const parsed = parseGif(bytes);
    expect(parsed.globalColorTable).not.toBeNull();
    for (const frame of parsed.frames) expect(frame.hasLocalColorTable).toBe(false);
  });

  it("honors a fixed palette without quantizing", () => {
    const palette = Uint8Array.of(0, 0, 0, 255, 255, 255, 255, 0, 0, 0, 0, 255);
    const rgba = new Uint8ClampedArray(4 * 4 * 4);
    for (let i = 0; i < 16; i++) {
      const color = (i % 4) * 3;
      rgba[i * 4] = palette[color];
      rgba[i * 4 + 1] = palette[color + 1];
      rgba[i * 4 + 2] = palette[color + 2];
      rgba[i * 4 + 3] = 255;
    }

    const bytes = encodeGif({ width: 4, height: 4, fixedPalette: palette, frames: [{ data: rgba }] });
    const composed = composeFrames(bytes);
    expect(Array.from(composed[0].rgba)).toEqual(Array.from(rgba));
  });

  it("respects maxColors", () => {
    const width = 32;
    const height = 32;
    const bytes = encodeGif({
      width,
      height,
      maxColors: 16,
      frames: [{ data: gradientFrame(width, height, 0) }],
    });

    const frame = decodeFrames(bytes)[0];
    const used = new Set(frame.pixels);
    expect(used.size).toBeLessThanOrEqual(16);
    expect(frame.colorTable.length / 3).toBeLessThanOrEqual(16);
  });

  it("produces decodable output for every dither mode", () => {
    const width = 40;
    const height = 40;
    const data = gradientFrame(width, height, 0);
    for (const dither of [false, "floyd-steinberg", "atkinson", "ordered"] as const) {
      const bytes = encodeGif({ width, height, maxColors: 8, dither, frames: [{ data }] });
      const composed = composeFrames(bytes);
      expect(composed[0].rgba.length).toBe(width * height * 4);

      // Dithering should trade banding for a lower average error.
      let error = 0;
      for (let i = 0; i < width * height; i++) {
        error += Math.abs(composed[0].rgba[i * 4] - data[i * 4]);
      }
      expect(error / (width * height)).toBeLessThan(40);
    }
  });

  it("writes the requested loop count and comment", () => {
    const { rgba } = flatFrame(8, 8, 4);
    const parsed = parseGif(
      encodeGif({ width: 8, height: 8, loop: 3, comment: "made by gifwarp", frames: [{ data: rgba }] }),
    );
    expect(parsed.loopCount).toBe(3);
    expect(parsed.comments).toEqual(["made by gifwarp"]);
  });

  it("omits the loop block for a negative loop count", () => {
    const { rgba } = flatFrame(8, 8, 4);
    const parsed = parseGif(encodeGif({ width: 8, height: 8, loop: -1, frames: [{ data: rgba }] }));
    expect(parsed.loopCount).toBe(-1);
  });

  it("survives noisy photographic input", () => {
    const width = 64;
    const height = 64;
    const random = makeRandom(31337);
    const data = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < width * height; i++) {
      data[i * 4] = random() * 255;
      data[i * 4 + 1] = random() * 255;
      data[i * 4 + 2] = random() * 255;
      data[i * 4 + 3] = 255;
    }

    const bytes = encodeGif({ width, height, frames: [{ data }] });
    const theirs = decompressFrames(parseGIF(bytes.buffer as ArrayBuffer), true)[0];
    expect(theirs.pixels.length).toBe(width * height);

    let error = 0;
    for (let i = 0; i < width * height * 4; i += 4) error += Math.abs(theirs.patch[i] - data[i]);
    expect(error / (width * height)).toBeLessThan(30);
  });

  it("rejects malformed input", () => {
    expect(() => encodeGif({ width: 4, height: 4, frames: [] })).toThrow(GifError);
    expect(() => new GifEncoder({ width: 0, height: 4 })).toThrow(GifError);
    expect(() => new GifEncoder({ width: 4, height: 4 }).addFrame(new Uint8Array(8))).toThrow(
      /64 RGBA bytes/,
    );
  });
});

describe("GifEncoder", () => {
  it("matches encodeGif frame for frame on opaque input", () => {
    const width = 32;
    const height = 24;
    const sources = [0, 1, 2].map((i) => gradientFrame(width, height, i));

    const encoder = new GifEncoder({ width, height });
    for (const data of sources) encoder.addFrame(data, { delay: 40 });
    const streamed = encoder.finish();
    const eager = encodeGif({
      width,
      height,
      frames: sources.map((data) => ({ data, delay: 40 })),
    });

    expect(Array.from(streamed)).toEqual(Array.from(eager));
  });

  it("counts frames and refuses use after finishing", () => {
    const { rgba } = flatFrame(8, 8, 4);
    const encoder = new GifEncoder({ width: 8, height: 8 });
    encoder.addFrame(rgba);
    expect(encoder.frameCount).toBe(1);
    encoder.finish();
    expect(() => encoder.addFrame(rgba)).toThrow(/finished/);
  });

  it("writes a valid empty animation when no frames are added", () => {
    const bytes = new GifEncoder({ width: 4, height: 4 }).finish();
    expect(readGifInfo(bytes).frameCount).toBe(0);
  });

  it("accepts a per-frame disposal override", () => {
    const { rgba } = flatFrame(8, 8, 4);
    const encoder = new GifEncoder({ width: 8, height: 8 });
    encoder.addFrame(rgba, { disposal: Disposal.RestoreBackground });
    const parsed = parseGif(encoder.finish());
    expect(parsed.frames[0].disposal).toBe(Disposal.RestoreBackground);
  });

  it("does not delta-optimize frames with non-preserving disposal", () => {
    const red = new Uint8ClampedArray([255, 0, 0, 255, 255, 0, 0, 255]);
    const blueThenRed = new Uint8ClampedArray([0, 0, 255, 255, 255, 0, 0, 255]);
    const bytes = encodeGif({
      width: 2,
      height: 1,
      frames: [
        { data: red },
        { data: blueThenRed, disposal: Disposal.RestoreBackground },
        { data: blueThenRed },
      ],
    });

    const parsed = parseGif(bytes);
    expect(parsed.frames[1].width).toBe(2);
    expect(parsed.frames[2].width).toBe(2);
    const composed = composeFrames(bytes);
    expect(Array.from(composed[2].rgba)).toEqual(Array.from(blueThenRed));
  });
});

describe("transparent palette slot", () => {
  const width = 32;
  const height = 16;

  /** 256 distinct colors, far enough apart that each maps to itself. */
  function fullPalette(): Uint8Array {
    const palette = new Uint8Array(256 * 3);
    for (let i = 0; i < 256; i++) {
      palette[i * 3] = i;
      palette[i * 3 + 1] = 255 - i;
      palette[i * 3 + 2] = (i * 37) & 0xff;
    }
    return palette;
  }

  /** One pixel per palette entry, with every 7th pixel made transparent. */
  function imageUsing(palette: Uint8Array, withHoles: boolean): Uint8ClampedArray {
    const rgba = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < width * height; i++) {
      const c = (i % 256) * 3;
      rgba[i * 4] = palette[c];
      rgba[i * 4 + 1] = palette[c + 1];
      rgba[i * 4 + 2] = palette[c + 2];
      rgba[i * 4 + 3] = withHoles && i % 7 === 3 ? 0 : 255;
    }
    return rgba;
  }

  function expectAlphaPreserved(source: Uint8ClampedArray, rendered: Uint8ClampedArray): void {
    for (let i = 0; i < width * height; i++) {
      expect(rendered[i * 4 + 3], `alpha of pixel ${i}`).toBe(source[i * 4 + 3] === 0 ? 0 : 255);
    }
  }

  it("never maps an opaque color onto index 255 of a full fixed palette", () => {
    const palette = fullPalette();
    const rgba = imageUsing(palette, true);
    const bytes = encodeGif({ width, height, fixedPalette: palette, frames: [{ data: rgba }] });

    const [frame] = decodeFrames(bytes);
    expect(frame.transparentIndex).toBe(255);
    for (let i = 0; i < width * height; i++) {
      if (rgba[i * 4 + 3] !== 0) expect(frame.pixels[i]).not.toBe(255);
      else expect(frame.pixels[i]).toBe(255);
    }
    expectAlphaPreserved(rgba, composeFrames(bytes)[0].rgba);
  });

  it("never maps an opaque color onto index 255 of a full frame palette", () => {
    const palette = fullPalette();
    const rgba = imageUsing(palette, true);
    const encoder = new GifEncoder({ width, height, transparent: true });
    encoder.addFrame(rgba, { palette });
    const bytes = encoder.finish();

    const [frame] = decodeFrames(bytes);
    expect(frame.transparentIndex).toBe(255);
    for (let i = 0; i < width * height; i++) {
      if (rgba[i * 4 + 3] !== 0) expect(frame.pixels[i]).not.toBe(255);
    }
    expectAlphaPreserved(rgba, composeFrames(bytes)[0].rgba);
  });

  it("keeps changed pixels visible when a 256-color global palette later needs a transparent slot", () => {
    // 256 well separated colors quantize to a full 256-entry palette.
    const first = imageUsing(fullPalette(), false);
    // All pixels but one change, so the second frame is an optimized patch that
    // needs the transparent slot while still using every palette color.
    const second = shift(first, width, height, 1);
    const kept = (5 * width + 5) * 4;
    second.set(first.subarray(kept, kept + 4), kept);
    const encoder = new GifEncoder({ width, height, palette: "global" });
    encoder.addFrame(first);
    encoder.addFrame(second);
    const bytes = encoder.finish();

    const parsed = parseGif(bytes);
    expect(parsed.globalColorTable!.length).toBe(256 * 3);
    const frames = decodeFrames(bytes);
    expect(frames[1].transparentIndex).toBe(255);

    let changed = 0;
    for (let i = 0; i < width * height; i++) {
      const p = i * 4;
      const same = second.subarray(p, p + 4).every((value, k) => value === first[p + k]);
      if (!same) {
        changed++;
        // A changed pixel written as the transparent index would keep showing
        // the previous frame's color.
        expect(frames[1].pixels[i], `pixel ${i}`).not.toBe(255);
      }
    }
    expect(changed).toBe(width * height - 1);
    const composed = composeFrames(bytes);
    expect(Array.from(composed[0].rgba)).toEqual(Array.from(first));
  });

  it("uses all 256 entries of a palette when there is no transparency", () => {
    const palette = fullPalette();
    const rgba = imageUsing(palette, false);
    const bytes = encodeGif({ width, height, fixedPalette: palette, frames: [{ data: rgba }] });

    const [frame] = decodeFrames(bytes);
    expect(frame.transparentIndex).toBe(-1);
    expect(new Set(frame.pixels).size).toBe(256);
    expect(Array.from(composeFrames(bytes)[0].rgba)).toEqual(Array.from(rgba));
  });

  it("rejects palettes that are empty, ragged or larger than 256 colors", () => {
    const rgba = new Uint8ClampedArray(4 * 4 * 4);
    for (const bad of [new Uint8Array(0), new Uint8Array(4), new Uint8Array(257 * 3)]) {
      expect(() => encodeGif({ width: 4, height: 4, fixedPalette: bad, frames: [{ data: rgba }] }))
        .toThrow(GifError);
      expect(() => new GifEncoder({ width: 4, height: 4 }).addFrame(rgba, { palette: bad }))
        .toThrow(GifError);
    }
  });
});

describe("encoder edge cases", () => {
  function solid(width: number, height: number, color: number[]): Uint8ClampedArray {
    const rgba = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < width * height; i++) rgba.set(color, i * 4);
    return rgba;
  }

  it("lets unchanged pixels show through when alphaThreshold is 0", () => {
    const first = solid(4, 4, [200, 10, 10, 255]);
    const second = first.slice();
    second.set([0, 255, 0, 255], 0);
    second.set([0, 0, 255, 255], 15 * 4);
    const frames = [{ data: first }, { data: second }];
    const composed = composeFrames(encodeGif({ width: 4, height: 4, alphaThreshold: 0, frames }));
    expect(composed[1].rgba).toEqual(second);
  });

  it("keeps all 256 colors when a frame repaints every pixel", () => {
    const frame = (phase: number) => {
      const rgba = solid(16, 16, [0, 0, 0, 255]);
      for (let i = 0; i < 256; i++) {
        rgba[i * 4] = (i + phase) & 0xff;
        rgba[i * 4 + 1] = phase;
      }
      return rgba;
    };
    const second = frame(9);
    const bytes = encodeGif({ width: 16, height: 16, frames: [{ data: frame(0) }, { data: second }] });
    expect(composeFrames(bytes)[1].rgba).toEqual(second);
  });

  it("finds rare colors for a global palette on images too large to sample fully", () => {
    const rgba = solid(1200, 1000, [0, 0, 0, 255]);
    rgba.set([255, 0, 0, 255], 1201 * 4);
    const bytes = encodeGif({ width: 1200, height: 1000, palette: "global", frames: [{ data: rgba }] });
    const composed = composeFrames(bytes)[0].rgba;
    expect(Array.from(composed.subarray(1201 * 4, 1202 * 4))).toEqual([255, 0, 0, 255]);
  });

  it("saturates delays and loop counts instead of wrapping them", () => {
    const data = solid(2, 2, [1, 2, 3, 255]);
    for (const value of [655_360, 1_000_000, Infinity]) {
      const info = readGifInfo(
        encodeGif({ width: 2, height: 2, loop: value, frames: [{ data, delay: value }] }),
      );
      expect(info.duration).toBe(655_350);
      expect(info.loopCount).toBe(65_535);
    }
  });

  it("round-trips a non-ASCII comment, even across sub-blocks", () => {
    const data = solid(2, 2, [1, 2, 3, 255]);
    for (const comment of ["日本語 é", "a" + "あ".repeat(200)]) {
      const bytes = encodeGif({ width: 2, height: 2, comment, frames: [{ data }] });
      expect(parseGif(bytes).comments).toEqual([comment]);
    }
  });

  it("treats a fractional maxColors as the whole number below it", () => {
    const { rgba } = flatFrame(64, 64, 200);
    const frames = [{ data: rgba }];
    expect(encodeGif({ width: 64, height: 64, maxColors: 100.5, frames })).toEqual(
      encodeGif({ width: 64, height: 64, maxColors: 100, frames }),
    );
  });

  it("refuses a size that would round down to nothing", () => {
    expect(() => new GifEncoder({ width: 0.5, height: 2 })).toThrow(GifError);
  });
});
