import { describe, expect, it } from "vitest";
import { GIFEncoder, applyPalette, quantize } from "gifenc";
import { decompressFrames, parseGIF } from "gifuct-js";
import { GifReader } from "omggif";
import {
  DEFAULT_DECODE_LIMITS,
  Disposal,
  GifCompositor,
  GifError,
  composeFrameIterator,
  composeFrames,
  decodeFrameIterator,
  decodeFrames,
  decodeGif,
  encodeGif,
  parseGif,
  readGifInfo,
} from "../src/index.js";
import { buildRawGif, flatFrame, gradientFrame, interlaceRows, makeRandom } from "./helpers.js";


/**
 * Produces a GIF with an implementation that shares no code with ours, so the
 * decoder is checked against a real third-party writer rather than itself.
 */
function encodeWithGifenc(
  width: number,
  height: number,
  frames: Uint8ClampedArray[],
  options: { transparent?: boolean } = {},
): Uint8Array {
  const encoder = GIFEncoder();
  for (const frame of frames) {
    const palette = quantize(frame, 256, { format: options.transparent ? "rgba4444" : "rgb565" });
    const indices = applyPalette(frame, palette, options.transparent ? "rgba4444" : "rgb565");
    encoder.writeFrame(indices, width, height, {
      palette,
      delay: 40,
      transparent: options.transparent,
    });
  }
  encoder.finish();
  return encoder.bytes();
}

describe("parseGif", () => {
  it("rejects buffers that are not GIFs", () => {
    expect(() => parseGif(new Uint8Array(4))).toThrow(GifError);
    expect(() => parseGif(new Uint8Array(64))).toThrow(/signature/);
  });

  it("reads screen size, loop count and frame count without decoding pixels", () => {
    const frames = [0, 1, 2].map((i) => gradientFrame(40, 30, i));
    const bytes = encodeWithGifenc(40, 30, frames);
    const info = readGifInfo(bytes);

    expect(info.width).toBe(40);
    expect(info.height).toBe(30);
    expect(info.frameCount).toBe(3);
    expect(info.isAnimated).toBe(true);
    expect(info.duration).toBe(120);
  });

  it("keeps frame payloads as ranges into the source buffer", () => {
    const bytes = encodeWithGifenc(32, 32, [gradientFrame(32, 32, 0)]);
    const parsed = parseGif(bytes);
    expect(parsed.bytes).toBe(bytes);
    expect(parsed.frames[0].dataRanges.length % 2).toBe(0);
    expect(parsed.frames[0].dataLength).toBeGreaterThan(0);
  });

  it("accepts an ArrayBuffer as well as a view", () => {
    const bytes = encodeWithGifenc(16, 16, [gradientFrame(16, 16, 0)]);
    const copy = bytes.slice();
    expect(parseGif(copy.buffer).frames.length).toBe(1);
  });

  it("reads only the bytes a non-zero byteOffset view covers", () => {
    const bytes = encodeWithGifenc(16, 16, [gradientFrame(16, 16, 0)]);
    const padded = new Uint8Array(bytes.length + 64).fill(0xaa);
    padded.set(bytes, 37);
    const expected = decodeFrames(bytes)[0];

    const view = padded.subarray(37, 37 + bytes.length);
    expect(view.byteOffset).toBe(37);
    const fromView = decodeFrames(view)[0];
    expect(fromView.pixels).toEqual(expected.pixels);
    expect(fromView.rgba).toEqual(expected.rgba);
    expect(parseGif(view).bytes.length).toBe(bytes.length);

    const clamped = new Uint8ClampedArray(padded.buffer, 37, bytes.length);
    const parsed = parseGif(clamped);
    expect(parsed.bytes.byteOffset).toBe(37);
    expect(parsed.bytes.length).toBe(bytes.length);
    expect(decodeFrames(clamped)[0].pixels).toEqual(expected.pixels);
    expect(readGifInfo(clamped).frameCount).toBe(1);
  });

  it("does not carry a graphics control extension past plain text", () => {
    // GCE -> Plain Text -> Image. The GCE belongs to the Plain Text graphic
    // rendering block, so the image must retain default control values.
    const bytes = new Uint8Array([
      ...Array.from("GIF89a", (char) => char.charCodeAt(0)),
      1, 0, 1, 0, 0x80, 0, 0,
      0, 0, 0, 255, 0, 0,
      0x21, 0xf9, 4, 1, 5, 0, 1, 0,
      0x21, 0x01, 12, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
      0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0,
      2, 2, 0x44, 1, 0, 0x3b,
    ]);

    const frame = parseGif(bytes).frames[0];
    expect(frame.delay).toBe(0);
    expect(frame.transparentIndex).toBe(-1);
  });
});

describe("decodeFrames", () => {
  it("matches gifuct-js pixel for pixel on a third-party encoded animation", () => {
    const width = 64;
    const height = 48;
    const frames = [0, 1, 2, 3, 4].map((i) => gradientFrame(width, height, i));
    const bytes = encodeWithGifenc(width, height, frames);

    const ours = decodeFrames(bytes);
    const theirs = decompressFrames(parseGIF(bytes.buffer as ArrayBuffer), true);

    expect(ours.length).toBe(theirs.length);
    for (let i = 0; i < ours.length; i++) {
      expect(ours[i].width).toBe(theirs[i].dims.width);
      expect(ours[i].height).toBe(theirs[i].dims.height);
      expect(ours[i].left).toBe(theirs[i].dims.left);
      expect(ours[i].top).toBe(theirs[i].dims.top);
      expect(ours[i].delay).toBe(theirs[i].delay);
      expect(Array.from(ours[i].pixels)).toEqual(Array.from(theirs[i].pixels));
      expect(Array.from(ours[i].rgba!)).toEqual(Array.from(theirs[i].patch));
    }
  });

  it("matches gifuct-js on transparent animations", () => {
    const width = 40;
    const height = 40;
    const frames = [0, 1, 2].map((phase) => {
      const rgba = gradientFrame(width, height, phase);
      for (let i = 0; i < width * height; i++) {
        if ((i + phase) % 3 === 0) rgba[i * 4 + 3] = 0;
      }
      return rgba;
    });
    const bytes = encodeWithGifenc(width, height, frames, { transparent: true });

    const ours = decodeFrames(bytes);
    const theirs = decompressFrames(parseGIF(bytes.buffer as ArrayBuffer), true);
    for (let i = 0; i < ours.length; i++) {
      expect(Array.from(ours[i].pixels)).toEqual(Array.from(theirs[i].pixels));
      expect(Array.from(ours[i].rgba!)).toEqual(Array.from(theirs[i].patch));
    }
  });

  it("decodes interlaced images", () => {
    const width = 37; // Deliberately not a multiple of the interlace steps.
    const height = 23;
    const random = makeRandom(9);
    const palette = Array.from({ length: 16 }, () => [
      Math.floor(random() * 256),
      Math.floor(random() * 256),
      Math.floor(random() * 256),
    ]);
    const indices = new Uint8Array(width * height);
    for (let i = 0; i < indices.length; i++) indices[i] = Math.floor(random() * 16);

    const bytes = buildRawGif({
      width,
      height,
      palette,
      indices: interlaceRows(indices, width, height),
      interlaced: true,
    });

    expect(parseGif(bytes).frames[0].interlaced).toBe(true);
    expect(Array.from(decodeFrames(bytes)[0].pixels)).toEqual(Array.from(indices));
  });

  it("skips RGBA generation when asked", () => {
    const bytes = encodeWithGifenc(16, 16, [gradientFrame(16, 16, 0)]);
    expect(decodeFrames(bytes, { rgba: false })[0].rgba).toBeUndefined();
  });

  it("keeps the color of the transparent entry and drops only its alpha", () => {
    const indices = new Uint8Array(16).fill(1);
    indices[0] = 0;
    const bytes = buildRawGif({
      width: 4,
      height: 4,
      palette: [
        [10, 20, 30],
        [200, 100, 50],
      ],
      indices,
      transparentIndex: 0,
    });

    const frame = decodeFrames(bytes)[0];
    expect(frame.transparentIndex).toBe(0);
    expect(Array.from(frame.rgba!.subarray(0, 8))).toEqual([10, 20, 30, 0, 200, 100, 50, 255]);
  });
});

describe("decodeFrameIterator", () => {
  it("produces the same frames as the eager decoder", () => {
    const bytes = encodeWithGifenc(32, 24, [0, 1, 2].map((i) => gradientFrame(32, 24, i)));
    const eager = decodeFrames(bytes);
    const lazy = [...decodeFrameIterator(bytes)];

    expect(lazy.length).toBe(eager.length);
    for (let i = 0; i < eager.length; i++) {
      expect(Array.from(lazy[i].pixels)).toEqual(Array.from(eager[i].pixels));
    }
  });

  it("decodes only the frames that are pulled", () => {
    const bytes = encodeWithGifenc(32, 24, [0, 1, 2, 3].map((i) => gradientFrame(32, 24, i)));
    const iterator = decodeFrameIterator(bytes);
    const first = iterator.next();
    expect(first.done).toBe(false);
    expect(first.value!.index).toBe(0);
    iterator.return?.(undefined);
  });

  it("still produces correct pixels with reuseBuffers", () => {
    const bytes = encodeWithGifenc(32, 24, [0, 1, 2].map((i) => gradientFrame(32, 24, i)));
    const eager = decodeFrames(bytes);
    let i = 0;
    for (const frame of decodeFrameIterator(bytes, { reuseBuffers: true })) {
      expect(frame.pixels.length).toBe(frame.width * frame.height);
      expect(Array.from(frame.pixels)).toEqual(Array.from(eager[i].pixels));
      i++;
    }
    expect(i).toBe(3);
  });
});

describe("GifCompositor", () => {
  it("leaves earlier pixels in place for disposal None", () => {
    const compositor = new GifCompositor(4, 2);
    const base = {
      left: 0,
      top: 0,
      width: 4,
      height: 2,
      delay: 0,
      disposal: Disposal.None,
      transparentIndex: -1,
      colorTable: Uint8Array.of(255, 0, 0, 0, 255, 0),
      pixels: new Uint8Array(8).fill(0),
      index: 0,
    };
    compositor.render(base);

    const patch = {
      ...base,
      left: 2,
      top: 0,
      width: 2,
      height: 1,
      transparentIndex: -1,
      pixels: Uint8Array.of(1, 1),
      index: 1,
    };
    const screen = compositor.render(patch);

    expect(Array.from(screen.subarray(0, 4))).toEqual([255, 0, 0, 255]);
    expect(Array.from(screen.subarray(8, 12))).toEqual([0, 255, 0, 255]);
    expect(Array.from(screen.subarray(16, 20))).toEqual([255, 0, 0, 255]);
  });

  it("clears the previous rectangle for disposal RestoreBackground", () => {
    const compositor = new GifCompositor(2, 1);
    compositor.render({
      left: 0,
      top: 0,
      width: 1,
      height: 1,
      delay: 0,
      disposal: Disposal.RestoreBackground,
      transparentIndex: -1,
      colorTable: Uint8Array.of(255, 0, 0),
      pixels: Uint8Array.of(0),
      index: 0,
    });
    const screen = compositor.render({
      left: 1,
      top: 0,
      width: 1,
      height: 1,
      delay: 0,
      disposal: Disposal.None,
      transparentIndex: -1,
      colorTable: Uint8Array.of(0, 0, 255),
      pixels: Uint8Array.of(0),
      index: 1,
    });

    expect(Array.from(screen.subarray(0, 4))).toEqual([0, 0, 0, 0]);
    expect(Array.from(screen.subarray(4, 8))).toEqual([0, 0, 255, 255]);
  });

  it("restores the saved canvas for disposal RestorePrevious", () => {
    const compositor = new GifCompositor(1, 1);
    compositor.render({
      left: 0,
      top: 0,
      width: 1,
      height: 1,
      delay: 0,
      disposal: Disposal.None,
      transparentIndex: -1,
      colorTable: Uint8Array.of(1, 2, 3),
      pixels: Uint8Array.of(0),
      index: 0,
    });
    compositor.render({
      left: 0,
      top: 0,
      width: 1,
      height: 1,
      delay: 0,
      disposal: Disposal.RestorePrevious,
      transparentIndex: -1,
      colorTable: Uint8Array.of(9, 9, 9),
      pixels: Uint8Array.of(0),
      index: 1,
    });
    const screen = compositor.render({
      left: 0,
      top: 0,
      width: 1,
      height: 1,
      delay: 0,
      disposal: Disposal.None,
      transparentIndex: 0,
      colorTable: Uint8Array.of(9, 9, 9),
      pixels: Uint8Array.of(0),
      index: 2,
    });

    expect(Array.from(screen)).toEqual([1, 2, 3, 255]);
  });

  it("agrees with omggif byte for byte where omggif has an opinion", () => {
    // omggif blits each frame onto a canvas but deliberately leaves disposal to
    // its caller, so its output is only comparable for animations whose frames
    // ask for no disposal. Within that range it is an independent check on
    // decompression, palettes, frame placement and transparent blitting.
    const width = 40;
    const height = 32;
    const sources = [0, 1, 2, 3].map((i) => gradientFrame(width, height, i));
    const bytes = encodeWithGifenc(width, height, sources);

    for (const frame of parseGif(bytes).frames) {
      expect(frame.disposal).toBeLessThanOrEqual(Disposal.None);
    }

    const reader = new GifReader(bytes);
    const canvas = new Uint8Array(width * height * 4);
    const ours = composeFrames(bytes);

    expect(reader.numFrames()).toBe(ours.length);
    for (let i = 0; i < ours.length; i++) {
      reader.decodeAndBlitFrameRGBA(i, canvas);
      expect(Array.from(ours[i].rgba)).toEqual(Array.from(canvas));
    }
  });

  it("composes an animation into full-screen frames", () => {
    const width = 24;
    const height = 16;
    const sources = [0, 1, 2].map((i) => gradientFrame(width, height, i));
    const bytes = encodeWithGifenc(width, height, sources);

    const composed = composeFrames(bytes);
    expect(composed.length).toBe(3);
    for (const frame of composed) {
      expect(frame.rgba.length).toBe(width * height * 4);
      expect(frame.width).toBe(width);
    }
    // Independent buffers, since composeFrames copies.
    expect(composed[0].rgba).not.toBe(composed[1].rgba);
  });
});

describe("decodeGif", () => {
  it("carries file level metadata alongside the frames", () => {
    const { rgba } = flatFrame(20, 20, 8);
    const bytes = encodeWithGifenc(20, 20, [rgba, rgba]);
    const gif = decodeGif(bytes);

    expect(gif.version).toBe("GIF89a");
    expect(gif.width).toBe(20);
    expect(gif.frames.length).toBe(2);
    expect(gif.loopCount).toBe(0);
  });
});

describe("GifCompositor clipping", () => {
  const screenWidth = 6;
  const screenHeight = 5;
  // Entry i is (i, 255 - i, i * 7), so every index renders to a distinct color.
  const colorTable = new Uint8Array(256 * 3);
  for (let i = 0; i < 256; i++) colorTable.set([i, 255 - i, (i * 7) & 0xff], i * 3);

  interface Case {
    left: number;
    top: number;
    width: number;
    height: number;
    disposal: (typeof Disposal)[keyof typeof Disposal];
    transparentIndex?: number;
  }

  function frameFor(spec: Case, index: number) {
    const pixels = new Uint8Array(spec.width * spec.height);
    for (let i = 0; i < pixels.length; i++) pixels[i] = (index * 50 + i + 1) & 0xff;
    return {
      ...spec,
      transparentIndex: spec.transparentIndex ?? -1,
      delay: 0,
      colorTable,
      pixels,
      index,
    };
  }

  /** Per-pixel reference: obviously correct, and far too slow to ship. */
  function reference(frames: ReturnType<typeof frameFor>[]): number[][] {
    const screen = new Array(screenWidth * screenHeight).fill(0);
    const out: number[][] = [];
    let pending: { frame: ReturnType<typeof frameFor>; snapshot: number[] } | null = null;
    const covers = (f: ReturnType<typeof frameFor>, x: number, y: number) =>
      x - f.left >= 0 && x - f.left < f.width && y - f.top >= 0 && y - f.top < f.height;

    for (const frame of frames) {
      if (pending) {
        for (let y = 0; y < screenHeight; y++) {
          for (let x = 0; x < screenWidth; x++) {
            if (!covers(pending.frame, x, y)) continue;
            const i = y * screenWidth + x;
            if (pending.frame.disposal === Disposal.RestoreBackground) screen[i] = 0;
            if (pending.frame.disposal === Disposal.RestorePrevious) screen[i] = pending.snapshot[i];
          }
        }
      }
      const snapshot = screen.slice();
      for (let y = 0; y < screenHeight; y++) {
        for (let x = 0; x < screenWidth; x++) {
          if (!covers(frame, x, y)) continue;
          const index = frame.pixels[(y - frame.top) * frame.width + (x - frame.left)];
          if (index === frame.transparentIndex) continue;
          const c = index * 3;
          screen[y * screenWidth + x] =
            (255 << 24) | (colorTable[c + 2] << 16) | (colorTable[c + 1] << 8) | colorTable[c];
        }
      }
      pending = { frame, snapshot };
      out.push(screen.map((v) => v >>> 0));
    }
    return out;
  }

  function render(specs: Case[]): { actual: number[][]; expected: number[][] } {
    const base: Case = { left: 0, top: 0, width: screenWidth, height: screenHeight, disposal: Disposal.None };
    const frames = [base, ...specs].map(frameFor);
    const compositor = new GifCompositor(screenWidth, screenHeight);
    const actual = frames.map((frame) => {
      const rgba = compositor.render(frame);
      const words: number[] = [];
      for (let i = 0; i < rgba.length; i += 4) {
        words.push(((rgba[i + 3] << 24) | (rgba[i + 2] << 16) | (rgba[i + 1] << 8) | rgba[i]) >>> 0);
      }
      return words;
    });
    return { actual, expected: reference(frames) };
  }

  const rects: Array<[string, Omit<Case, "disposal">]> = [
    ["negative left and top", { left: -2, top: -1, width: 4, height: 3 }],
    ["overhanging right and bottom", { left: 4, top: 3, width: 4, height: 4 }],
    ["overhanging all four edges", { left: -1, top: -2, width: 9, height: 8 }],
    ["entirely off screen to the left", { left: -10, top: 0, width: 3, height: 3 }],
    ["entirely off screen below", { left: 0, top: 9, width: 3, height: 3 }],
    ["entirely off screen to the right", { left: 6, top: 0, width: 3, height: 3 }],
  ];

  for (const [name, rect] of rects) {
    for (const disposal of [Disposal.None, Disposal.RestoreBackground, Disposal.RestorePrevious]) {
      it(`draws a frame ${name} with disposal ${disposal}`, () => {
        const follow: Case = { left: 1, top: 1, width: 2, height: 2, disposal: Disposal.None };
        const { actual, expected } = render([{ ...rect, disposal }, follow]);
        expect(actual).toEqual(expected);
      });
    }
  }

  it("keeps transparent pixels see-through on a clipped frame", () => {
    const { actual, expected } = render([
      { left: -1, top: -1, width: 3, height: 3, disposal: Disposal.RestorePrevious, transparentIndex: 52 },
      { left: 5, top: -3, width: 4, height: 5, disposal: Disposal.RestoreBackground, transparentIndex: 103 },
      { left: 2, top: 2, width: 2, height: 2, disposal: Disposal.None },
    ]);
    expect(actual).toEqual(expected);
  });

  it("chains RestorePrevious across overhanging frames", () => {
    const { actual, expected } = render([
      { left: -3, top: 2, width: 5, height: 5, disposal: Disposal.RestorePrevious },
      { left: 3, top: -2, width: 5, height: 4, disposal: Disposal.RestorePrevious },
      { left: -1, top: -1, width: 8, height: 7, disposal: Disposal.RestoreBackground },
      { left: 0, top: 0, width: 1, height: 1, disposal: Disposal.None },
    ]);
    expect(actual).toEqual(expected);
  });
});

describe("structure validation", () => {
  const palette = [
    [0, 0, 0],
    [255, 0, 0],
    [0, 255, 0],
    [0, 0, 255],
  ];
  const indices = new Uint8Array(16 * 16);
  for (let i = 0; i < indices.length; i++) indices[i] = (i * 7) % 4;

  function sample(transparentIndex?: number): Uint8Array {
    return buildRawGif({ width: 16, height: 16, palette, indices, transparentIndex });
  }

  /** Offset of the image descriptor's LZW minimum code size byte. */
  function lzwSizeOffset(bytes: Uint8Array): number {
    const descriptor = bytes.indexOf(0x2c, 13 + 3 * 4);
    return descriptor + 10;
  }

  it("accepts GIF87a and GIF89a headers", () => {
    const gif89 = sample();
    const gif87 = gif89.slice();
    gif87[4] = 0x37;
    expect(parseGif(gif89).version).toBe("GIF89a");
    expect(parseGif(gif87).version).toBe("GIF87a");
    expect(decodeFrames(gif87)[0].pixels).toEqual(indices);
  });

  it("rejects unknown GIF versions", () => {
    for (const version of ["GIF88a", "GIF89b", "GIF8\0\0"]) {
      const bytes = sample();
      for (let i = 0; i < 6; i++) bytes[i] = version.charCodeAt(i);
      expect(() => parseGif(bytes)).toThrow(GifError);
      expect(() => parseGif(bytes)).toThrow(/version/);
    }
  });

  it("rejects a graphics control extension whose block size is not 4", () => {
    const bytes = sample(1);
    const gce = bytes.findIndex((value, i) => value === 0x21 && bytes[i + 1] === 0xf9);
    expect(bytes[gce + 2]).toBe(4);
    for (const size of [0, 3, 5]) {
      const broken = bytes.slice();
      broken[gce + 2] = size;
      expect(() => parseGif(broken)).toThrow(/block size/);
    }
  });

  it("rejects LZW minimum code sizes outside 2 to 8", () => {
    const bytes = sample();
    const at = lzwSizeOffset(bytes);
    expect(bytes[at]).toBe(2);
    for (const size of [0, 1, 9, 11, 12]) {
      const broken = bytes.slice();
      broken[at] = size;
      expect(() => parseGif(broken)).toThrow(GifError);
      expect(() => parseGif(broken)).toThrow(/LZW minimum code size/);
    }
    const eight = bytes.slice();
    eight[at] = 8;
    expect(() => parseGif(eight)).not.toThrow();
  });

  it("flags a frame whose image data has no terminating sub-block", () => {
    const bytes = sample();
    expect(Array.from(bytes.subarray(-2))).toEqual([0, 0x3b]);
    const cut = bytes.subarray(0, bytes.length - 2);

    const parsed = parseGif(cut);
    expect(parsed.frames[0].truncated).toBe(true);
    expect(parsed.truncated).toBe(true);
    // Every LZW byte is still there, so the frame decodes in full.
    expect(decodeFrames(cut)[0].pixels).toEqual(indices);

    expect(() => parseGif(cut, { allowTruncated: false })).toThrow(/terminating sub-block/);
    expect(() => decodeFrames(cut, { allowTruncated: false })).toThrow(GifError);
  });

  it("decodes a frame cut off inside a sub-block as far as it goes", () => {
    const bytes = sample();
    const cut = bytes.subarray(0, bytes.length - 6);
    const parsed = parseGif(cut);
    expect(parsed.frames[0].truncated).toBe(true);
    const [frame] = decodeFrames(cut);
    expect(frame.pixels.length).toBe(indices.length);
    expect(Array.from(frame.pixels.subarray(0, 32))).toEqual(Array.from(indices.subarray(0, 32)));

    expect(() => parseGif(cut, { allowTruncated: false })).toThrow(/Truncated image data/);
  });

  it("leaves the missing part of a cut-off frame at index 0 when buffers are reused", () => {
    for (const noisy of [false, true]) {
      // The two contents take the two LZW paths.
      const size = 32;
      const random = makeRandom(3);
      const data = [0, 1].map((phase) => {
        const rgba = new Uint8ClampedArray(size * size * 4).fill(255);
        for (let i = 0; i < size * size; i++) {
          rgba[i * 4] = noisy ? random() * 256 : ((i + phase) >> 3) & 0xff;
        }
        return { data: rgba };
      });
      const bytes = encodeGif({ width: size, height: size, optimize: false, frames: data });
      const { dataLength } = parseGif(bytes).frames[1];
      const cut = bytes.subarray(0, bytes.length - (dataLength >> 1));

      const eager = decodeFrames(cut);
      expect(eager[1].pixels[size * size - 1]).toBe(0);
      const reused = [];
      for (const frame of decodeFrameIterator(cut, { reuseBuffers: true })) {
        reused.push(frame.pixels.slice());
      }
      expect(reused).toEqual(eager.map((frame) => frame.pixels));
    }
  });

  it("reads comments that are not UTF-8 one byte per character", () => {
    const bytes = sample();
    const comment = [0x21, 0xfe, 2, 0x63, 0xe9, 0];
    const at = bytes.length - 1;
    const withComment = Uint8Array.from([...bytes.subarray(0, at), ...comment, 0x3b]);
    expect(parseGif(withComment).comments).toEqual(["cé"]);
  });

  it("reports a well-formed file as not truncated", () => {
    const parsed = parseGif(sample(1));
    expect(parsed.truncated).toBe(false);
    expect(parsed.frames[0].truncated).toBe(false);
    expect(() => parseGif(sample(1), { allowTruncated: false })).not.toThrow();
  });

  it("treats a missing trailer as truncation only", () => {
    const bytes = sample();
    const noTrailer = bytes.subarray(0, bytes.length - 1);
    const parsed = parseGif(noTrailer);
    expect(parsed.truncated).toBe(true);
    expect(parsed.frames[0].truncated).toBe(false);
    expect(() => parseGif(noTrailer, { allowTruncated: false })).toThrow(/trailer/);
  });

  it("throws on headers and descriptors cut short, whatever allowTruncated says", () => {
    const bytes = sample(1);
    const descriptor = bytes.indexOf(0x2c, 13 + 3 * 4);
    const gce = bytes.findIndex((value, i) => value === 0x21 && bytes[i + 1] === 0xf9);
    for (const end of [descriptor + 4, descriptor + 10, gce + 4, 13 + 5]) {
      expect(() => parseGif(bytes.subarray(0, end)), `cut at ${end}`).toThrow(GifError);
    }
  });
});

describe("decode limits", () => {
  /**
   * A GIF whose header and image descriptors claim the given sizes, while
   * carrying almost no data: one 2-bit LZW sub-block per frame. Decoding it
   * with no limits would allocate whatever the sizes say.
   */
  function claimedGif(screen: [number, number], frames: Array<[number, number]>): Uint8Array {
    const bytes: number[] = [];
    const short = (v: number) => bytes.push(v & 0xff, (v >> 8) & 0xff);
    for (const char of "GIF89a") bytes.push(char.charCodeAt(0));
    short(screen[0]);
    short(screen[1]);
    bytes.push(0x80, 0, 0, 0, 0, 0, 255, 255, 255); // Two-color global table.
    for (const [w, h] of frames) {
      bytes.push(0x2c);
      short(0);
      short(0);
      short(w);
      short(h);
      bytes.push(0, 2, 2, 0x4c, 0x01, 0); // Clear, 0, end; then terminator.
    }
    bytes.push(0x3b);
    return Uint8Array.from(bytes);
  }

  it("documents its defaults", () => {
    expect(DEFAULT_DECODE_LIMITS).toEqual({
      maxInputBytes: 256 * 1024 * 1024,
      maxScreenPixels: 8192 * 8192,
      maxFramePixels: 8192 * 8192,
      maxFrames: 100_000,
      maxTotalPixels: 1024 * 1024 * 1024,
    });
    expect(Object.isFrozen(DEFAULT_DECODE_LIMITS)).toBe(true);
  });

  it("rejects input larger than maxInputBytes", () => {
    const bytes = claimedGif([4, 4], [[4, 4]]);
    expect(() => parseGif(bytes, { limits: { maxInputBytes: bytes.length - 1 } })).toThrow(
      /Input size/,
    );
    expect(parseGif(bytes, { limits: { maxInputBytes: bytes.length } }).frames.length).toBe(1);
  });

  it("rejects a logical screen larger than maxScreenPixels", () => {
    const bytes = claimedGif([20, 10], [[1, 1]]);
    expect(() => parseGif(bytes, { limits: { maxScreenPixels: 199 } })).toThrow(/screen/);
    expect(() => parseGif(bytes, { limits: { maxScreenPixels: 200 } })).not.toThrow();
  });

  it("rejects a frame larger than maxFramePixels", () => {
    const bytes = claimedGif([4, 4], [[2, 2], [8, 5]]);
    expect(() => decodeFrames(bytes, { limits: { maxFramePixels: 39 } })).toThrow(/Frame pixel/);
    const frames = decodeFrames(bytes, { limits: { maxFramePixels: 40 } });
    expect(frames[1].pixels.length).toBe(40);
  });

  it("rejects more frames than maxFrames", () => {
    const bytes = claimedGif([4, 4], [[1, 1], [1, 1], [1, 1]]);
    expect(() => parseGif(bytes, { limits: { maxFrames: 2 } })).toThrow(/Frame count/);
    expect(parseGif(bytes, { limits: { maxFrames: 3 } }).frames.length).toBe(3);
  });

  it("rejects more decoded pixels in total than maxTotalPixels", () => {
    const bytes = claimedGif([10, 10], [[10, 10], [10, 10], [5, 4]]);
    expect(() => decodeFrames(bytes, { limits: { maxTotalPixels: 219 } })).toThrow(/Total/);
    expect(decodeFrames(bytes, { limits: { maxTotalPixels: 220 } }).length).toBe(3);
  });

  it("counts every full-screen copy against maxTotalPixels in composeFrames", () => {
    const bytes = claimedGif([10, 10], [[1, 1], [1, 1], [1, 1]]);
    expect(() => composeFrames(bytes, { limits: { maxTotalPixels: 299 } })).toThrow(/Composed/);
    expect(composeFrames(bytes, { limits: { maxTotalPixels: 300 } }).length).toBe(3);
  });

  it("throws GifError before allocating for a 65535 x 65535 frame", () => {
    // Without a limit this would need a 4 GiB index buffer and 16 GiB of RGBA,
    // which fails with a RangeError (or exhausts memory) instead.
    const bytes = claimedGif([65535, 65535], [[65535, 65535]]);
    for (const run of [
      () => parseGif(bytes),
      () => readGifInfo(bytes),
      () => decodeFrames(bytes),
      () => decodeFrameIterator(bytes, { reuseBuffers: true }).next(),
      () => composeFrames(bytes),
      () => composeFrameIterator(bytes).next(),
    ]) {
      expect(run).toThrow(GifError);
    }
    // A small screen does not let a huge frame through either.
    const huge = claimedGif([16, 16], [[65535, 65535]]);
    expect(() => decodeFrames(huge)).toThrow(/Frame pixel count 4294836225/);
  });

  it("checks a ParsedGif again when a call passes stricter limits", () => {
    const parsed = parseGif(claimedGif([4, 4], [[4, 4], [4, 4]]));
    expect(decodeFrames(parsed).length).toBe(2);
    expect(() => decodeFrames(parsed, { limits: { maxFrames: 1 } })).toThrow(GifError);
  });

  it("lifts a limit set to Infinity and refuses nonsense values", () => {
    const bytes = claimedGif([4, 4], [[1, 1]]);
    expect(() => parseGif(bytes, { limits: { maxInputBytes: Infinity } })).not.toThrow();
    for (const bad of [-1, Number.NaN, "10" as unknown as number]) {
      expect(() => parseGif(bytes, { limits: { maxFrames: bad } })).toThrow(RangeError);
    }
  });

  it("leaves ordinary files alone under the defaults", () => {
    const bytes = encodeWithGifenc(64, 48, [0, 1, 2].map((i) => gradientFrame(64, 48, i)));
    expect(decodeFrames(bytes).length).toBe(3);
    expect(composeFrames(bytes).length).toBe(3);
  });
});
