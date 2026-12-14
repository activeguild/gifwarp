import { Disposal } from "../types.js";
import type { ComposedFrame, DecodedFrame, ParseOptions, ParsedGif } from "../types.js";
import { decodeFrameIterator, toParsed } from "./decode.js";
import { limitError, pixelsOf, resolveLimits } from "./limits.js";
import { LITTLE_ENDIAN, packPalette } from "./rgba.js";

/** The part of a frame that lands on the screen, in both coordinate systems. */
interface Region {
  /** Screen column and row of the region's top-left corner. */
  left: number;
  top: number;
  /** Column and row inside the frame that map onto `left`, `top`. */
  sourceX: number;
  sourceY: number;
  width: number;
  height: number;
}

/**
 * Clips a frame rectangle against a `screenWidth` by `screenHeight` screen.
 * Offsets may be negative and the frame may overhang any edge, or miss the
 * screen entirely, in which case the region is empty.
 */
function clipToScreen(
  left: number,
  top: number,
  width: number,
  height: number,
  screenWidth: number,
  screenHeight: number,
): Region {
  const x0 = Math.max(0, left);
  const y0 = Math.max(0, top);
  const x1 = Math.min(screenWidth, left + width);
  const y1 = Math.min(screenHeight, top + height);
  if (x1 <= x0 || y1 <= y0) {
    return { left: 0, top: 0, sourceX: 0, sourceY: 0, width: 0, height: 0 };
  }
  return { left: x0, top: y0, sourceX: x0 - left, sourceY: y0 - top, width: x1 - x0, height: y1 - y0 };
}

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
  private pending: Region | null = null;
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

    // Apply the *previous* frame's disposal before drawing this one. Only the
    // clipped rectangle was drawn, so only it needs restoring.
    if (this.pending) {
      const region = this.pending;
      if (this.pendingDisposal === Disposal.RestoreBackground) {
        const fill = this.background;
        for (let y = 0; y < region.height; y++) {
          const start = (region.top + y) * width + region.left;
          canvas.fill(fill, start, start + region.width);
        }
      } else if (this.pendingDisposal === Disposal.RestorePrevious && this.saved) {
        const saved = this.saved;
        for (let y = 0; y < region.height; y++) {
          canvas.set(
            saved.subarray(y * region.width, (y + 1) * region.width),
            (region.top + y) * width + region.left,
          );
        }
      }
      this.pending = null;
    }

    // Clip against the logical screen: frames may overhang any edge.
    const region = clipToScreen(
      frame.left,
      frame.top,
      frame.width,
      frame.height,
      this.width,
      this.height,
    );
    const drawWidth = region.width;
    const drawHeight = region.height;

    if (frame.disposal === Disposal.RestorePrevious) {
      const size = drawWidth * drawHeight;
      if (!this.saved || this.saved.length < size) this.saved = new Uint32Array(size);
      for (let y = 0; y < drawHeight; y++) {
        const start = (region.top + y) * width + region.left;
        this.saved.set(canvas.subarray(start, start + drawWidth), y * drawWidth);
      }
    }

    const palette = packPalette(frame.colorTable, frame.transparentIndex, this.palette);
    const pixels = frame.pixels;
    const transparent = frame.transparentIndex;
    const frameWidth = frame.width;

    if (drawWidth > 0 && drawHeight > 0) {
      if (transparent < 0) {
        for (let y = 0; y < drawHeight; y++) {
          let source = (region.sourceY + y) * frameWidth + region.sourceX;
          let target = (region.top + y) * width + region.left;
          for (let x = 0; x < drawWidth; x++) canvas[target++] = palette[pixels[source++]];
        }
      } else {
        for (let y = 0; y < drawHeight; y++) {
          let source = (region.sourceY + y) * frameWidth + region.sourceX;
          let target = (region.top + y) * width + region.left;
          for (let x = 0; x < drawWidth; x++, source++, target++) {
            const index = pixels[source];
            if (index !== transparent) canvas[target] = palette[index];
          }
        }
      }
    }

    this.pending = region;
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
  options: ParseOptions & { copy?: boolean } = {},
): Generator<ComposedFrame, void, undefined> {
  const parsed = toParsed(source, options);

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
  options: ParseOptions = {},
): ComposedFrame[] {
  const parsed = toParsed(source, options);
  // Every frame keeps its own full-screen copy here, so that is what to bound.
  const limit = resolveLimits(options.limits).maxTotalPixels;
  const total = pixelsOf(parsed.width, parsed.height) * parsed.frames.length;
  if (total > limit) throw limitError("Composed pixel count", total, limit);
  return [...composeFrameIterator(parsed, { copy: true })];
}
