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
      encodeGif({ width: 8, height: 8, loop: 3, comment: "made by gifcodec", frames: [{ data: rgba }] }),
    );
    expect(parsed.loopCount).toBe(3);
    expect(parsed.comments).toEqual(["made by gifcodec"]);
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
});
