import { describe, expect, it } from "vitest";
import { GIFEncoder, applyPalette, quantize } from "gifenc";
import { decompressFrames, parseGIF } from "gifuct-js";
import { GifReader } from "omggif";
import {
  Disposal,
  GifCompositor,
  GifError,
  composeFrames,
  decodeFrameIterator,
  decodeFrames,
  decodeGif,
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
