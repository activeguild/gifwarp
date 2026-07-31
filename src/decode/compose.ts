import { Disposal } from "../types.js";
import type { ComposedFrame, DecodedFrame, ParsedGif } from "../types.js";
import { decodeFrameIterator } from "./decode.js";
import { parseGif } from "./parse.js";
import { LITTLE_ENDIAN, packPalette } from "./rgba.js";

/**
 * Draws decoded frames onto a logical screen, applying GIF's disposal rules.
 *
 * Frames in a GIF are patches, not pictures: each one covers part of the screen
 * and the previous frame usually shows through. Feeding raw frames straight to
 * a canvas is the single most common way to get a corrupted-looking animation.
 *
 * ```ts
 * const compositor = new GifCompositor(gif.width, gif.height);
 * for (const frame of decodeFrameIterator(bytes, { rgba: false })) {
 *   ctx.putImageData(new ImageData(compositor.render(frame), gif.width, gif.height), 0, 0);
 * }
 * ```
 */
export class GifCompositor {
  /** Logical screen width. */
  readonly width: number;
  /** Logical screen height. */
  readonly height: number;

  private readonly rgba: Uint8ClampedArray;
  private readonly canvas: Uint32Array;
  private readonly palette = new Uint32Array(256);
  private saved: Uint32Array | null = null;
  private pending: { left: number; top: number; width: number; height: number } | null = null;
  private pendingDisposal = Disposal.None as number;
  private background = 0;

  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    this.rgba = new Uint8ClampedArray(width * height * 4);
    this.canvas = new Uint32Array(this.rgba.buffer);
  }

  /**
   * Sets the color that {@link Disposal.RestoreBackground} clears to. GIF's own
   * background index is widely ignored in favor of transparency, which is the
   * default here.
   */
  setBackgroundColor(r: number, g: number, b: number, a = 255): void {
    this.background = LITTLE_ENDIAN
      ? ((a << 24) | (b << 16) | (g << 8) | r) >>> 0
      : ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
  }

  /** Clears the screen and forgets any pending disposal. */
  reset(): void {
    this.canvas.fill(0);
    this.saved = null;
    this.pending = null;
  }

  /**
   * Composites one frame and returns the whole screen as RGBA.
   *
   * The returned array is owned by the compositor and is overwritten by the
   * next call. Call `.slice()` on it if you need to keep it.
   */
  render(frame: DecodedFrame): Uint8ClampedArray {
    const { canvas, width } = this;

    // Apply the *previous* frame's disposal before drawing this one.
    if (this.pending) {
      const region = this.pending;
      if (this.pendingDisposal === Disposal.RestoreBackground) {
        const fill = this.background;
        for (let y = 0; y < region.height; y++) {
          const start = (region.top + y) * width + region.left;
          canvas.fill(fill, start, start + region.width);
        }
      } else if (this.pendingDisposal === Disposal.RestorePrevious && this.saved) {
        canvas.set(this.saved);
      }
      this.pending = null;
    }

    if (frame.disposal === Disposal.RestorePrevious) {
      if (!this.saved) this.saved = new Uint32Array(canvas.length);
      this.saved.set(canvas);
    }

    const palette = packPalette(frame.colorTable, frame.transparentIndex, this.palette);
    const pixels = frame.pixels;
    const transparent = frame.transparentIndex;
    const frameWidth = frame.width;

    // Clip against the logical screen: frames are allowed to overhang it.
    const drawWidth = Math.min(frameWidth, this.width - frame.left);
    const drawHeight = Math.min(frame.height, this.height - frame.top);

    if (drawWidth > 0 && drawHeight > 0) {
      if (transparent < 0) {
        for (let y = 0; y < drawHeight; y++) {
          let source = y * frameWidth;
          let target = (frame.top + y) * width + frame.left;
          for (let x = 0; x < drawWidth; x++) canvas[target++] = palette[pixels[source++]];
        }
      } else {
        for (let y = 0; y < drawHeight; y++) {
          let source = y * frameWidth;
          let target = (frame.top + y) * width + frame.left;
          for (let x = 0; x < drawWidth; x++, source++, target++) {
            const index = pixels[source];
            if (index !== transparent) canvas[target] = palette[index];
          }
        }
      }
    }

    this.pending = {
      left: Math.max(0, Math.min(frame.left, this.width)),
      top: Math.max(0, Math.min(frame.top, this.height)),
      width: Math.max(0, drawWidth),
      height: Math.max(0, drawHeight),
    };
    this.pendingDisposal = frame.disposal;

    return this.rgba;
  }
}

/**
 * Yields every frame already composited onto the logical screen.
 *
 * Each `rgba` is the compositor's own buffer and is overwritten on the next
 * iteration; pass `copy: true` to get an independent copy per frame.
 */
export function* composeFrameIterator(
  source: ArrayBuffer | Uint8Array | Uint8ClampedArray | ParsedGif,
  options: { copy?: boolean } = {},
): Generator<ComposedFrame, void, undefined> {
  const parsed =
    "frames" in (source as ParsedGif) && "bytes" in (source as ParsedGif)
      ? (source as ParsedGif)
      : parseGif(source as ArrayBuffer | Uint8Array);

  const compositor = new GifCompositor(parsed.width, parsed.height);
  for (const frame of decodeFrameIterator(parsed, { rgba: false, reuseBuffers: true })) {
    const rendered = compositor.render(frame);
    yield {
      width: parsed.width,
      height: parsed.height,
      rgba: options.copy ? rendered.slice() : rendered,
      delay: frame.delay,
      index: frame.index,
    };
  }
}

/** Composites every frame onto the logical screen and returns them all. */
export function composeFrames(
  source: ArrayBuffer | Uint8Array | Uint8ClampedArray | ParsedGif,
): ComposedFrame[] {
  return [...composeFrameIterator(source, { copy: true })];
}
