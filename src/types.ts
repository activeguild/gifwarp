/** Frame disposal method, as stored in the Graphics Control Extension. */
export const Disposal = {
  /** Decoder is free to do anything; treated as {@link Disposal.None}. */
  Unspecified: 0,
  /** Leave the frame in place; the next frame draws on top of it. */
  None: 1,
  /** Clear the frame's rectangle back to the background before the next frame. */
  RestoreBackground: 2,
  /** Restore the canvas to what it was before this frame was drawn. */
  RestorePrevious: 3,
} as const;

export type DisposalMethod = (typeof Disposal)[keyof typeof Disposal];

/** A single image block found while parsing, before its pixels are decoded. */
export interface RawFrame {
  /** X offset of this frame inside the logical screen. */
  readonly left: number;
  /** Y offset of this frame inside the logical screen. */
  readonly top: number;
  /** Width of this frame's image data. */
  readonly width: number;
  /** Height of this frame's image data. */
  readonly height: number;
  /** Whether the pixel rows are stored in the four interlaced passes. */
  readonly interlaced: boolean;
  /** Color table in use for this frame: the local one, else the global one. */
  readonly colorTable: Uint8Array | null;
  /** Whether {@link RawFrame.colorTable} came from this frame's image block. */
  readonly hasLocalColorTable: boolean;
  /** Index into the color table that is fully transparent, or -1 if none. */
  readonly transparentIndex: number;
  /** Frame duration in milliseconds. */
  readonly delay: number;
  /** How the canvas should be cleaned up after this frame is displayed. */
  readonly disposal: DisposalMethod;
  /** Whether the GIF asks the viewer to wait for user input after this frame. */
  readonly userInput: boolean;
  /** Initial LZW code size, in bits. */
  readonly lzwMinCodeSize: number;
  /** Byte offset of the first LZW sub-block payload inside the source buffer. */
  readonly dataStart: number;
  /** Sub-block `[start, end)` byte ranges of the LZW payload in the source. */
  readonly dataRanges: Int32Array;
  /** Total number of LZW payload bytes across every sub-block. */
  readonly dataLength: number;
  /**
   * Whether the file ended inside this frame's image data, before its
   * terminating zero-length sub-block. The frame still decodes as far as its
   * data goes; the rest of its pixels are left at index 0.
   */
  readonly truncated: boolean;
}

/** The structure of a GIF file, without any pixel data decoded. */
export interface ParsedGif {
  /** The source bytes the frames point into. */
  readonly bytes: Uint8Array;
  /** `"GIF87a"` or `"GIF89a"`. */
  readonly version: string;
  /** Logical screen width in pixels. */
  readonly width: number;
  /** Logical screen height in pixels. */
  readonly height: number;
  /** Global color table as packed RGB triplets, or `null` when absent. */
  readonly globalColorTable: Uint8Array | null;
  /** Index into the global color table used for the background. */
  readonly backgroundColorIndex: number;
  /** Number of extra loops; `0` means loop forever, `-1` means no loop block. */
  readonly loopCount: number;
  /** Every image block in file order. */
  readonly frames: RawFrame[];
  /** Contents of any comment extension blocks. */
  readonly comments: string[];
  /** Whether the file ended before its trailer byte. */
  readonly truncated: boolean;
}

/** Options for {@link parseGif}, and for every function that parses a buffer. */
export interface ParseOptions {
  /**
   * Accept a file that stops early — partway through a frame's image data or
   * before the trailer — and decode what is there. Defaults to `true`, since
   * cut-off GIFs are common. With `false` such a file throws a `GifError`.
   *
   * Files whose structure is invalid throw either way.
   */
  allowTruncated?: boolean;
  /**
   * Resource limits, checked while parsing and before any pixel buffer is
   * allocated. Omitted fields keep their defaults; see {@link DecodeLimits}.
   */
  limits?: DecodeLimits;
}

/**
 * Caps on how much work and memory decoding a file may cost. Exceeding one
 * throws a `GifError` before anything large is allocated. Each field defaults
 * to the value in `DEFAULT_DECODE_LIMITS`; pass `Infinity` to lift one.
 */
export interface DecodeLimits {
  /** Largest input accepted, in bytes. Default 256 MiB. */
  maxInputBytes?: number;
  /** Largest logical screen, as width × height. Default 8192 × 8192. */
  maxScreenPixels?: number;
  /** Largest single frame, as width × height. Default 8192 × 8192. */
  maxFramePixels?: number;
  /** Most image blocks in one file. Default 100,000. */
  maxFrames?: number;
  /**
   * Most pixels decoded across every frame together, the sum of each frame's
   * width × height. {@link composeFrames}, which keeps a full-screen copy of
   * every frame, also counts screen width × height per frame against it.
   * Default 2^30.
   */
  maxTotalPixels?: number;
}

/** A frame with its pixels decoded. */
export interface DecodedFrame {
  /** X offset of this frame inside the logical screen. */
  readonly left: number;
  /** Y offset of this frame inside the logical screen. */
  readonly top: number;
  /** Width of this frame's image data. */
  readonly width: number;
  /** Height of this frame's image data. */
  readonly height: number;
  /** Frame duration in milliseconds. */
  readonly delay: number;
  /** How the canvas should be cleaned up after this frame is displayed. */
  readonly disposal: DisposalMethod;
  /** Index into the color table that is fully transparent, or -1 if none. */
  readonly transparentIndex: number;
  /** Color table in use for this frame, as packed RGB triplets. */
  readonly colorTable: Uint8Array;
  /** One color table index per pixel, `width * height` long, row major. */
  readonly pixels: Uint8Array;
  /**
   * `width * height * 4` RGBA bytes for this frame's rectangle alone, present
   * only when decoding was asked for it. This is *not* the full canvas — use
   * {@link composeFrames} or {@link GifCompositor} for that.
   */
  readonly rgba?: Uint8ClampedArray;
  /** Index of this frame in the file. */
  readonly index: number;
}

/** Options for {@link decodeFrames} and {@link decodeFrameIterator}. */
export interface DecodeOptions extends ParseOptions {
  /**
   * Also produce {@link DecodedFrame.rgba} for each frame. Defaults to `true`.
   * Turn it off when you only need palette indices, or when you are going to
   * composite frames anyway.
   */
  rgba?: boolean;
  /**
   * Reuse one scratch buffer for the decoded index pixels across frames instead
   * of allocating per frame. Only safe when each frame is consumed before the
   * next one is produced, so it is honored by {@link decodeFrameIterator} only.
   * Defaults to `false`.
   */
  reuseBuffers?: boolean;
}

/** A fully composited animation frame covering the whole logical screen. */
export interface ComposedFrame {
  /** Logical screen width. */
  readonly width: number;
  /** Logical screen height. */
  readonly height: number;
  /** `width * height * 4` RGBA bytes covering the whole logical screen. */
  readonly rgba: Uint8ClampedArray;
  /** Frame duration in milliseconds. */
  readonly delay: number;
  /** Index of this frame in the file. */
  readonly index: number;
}

/** Pixel data accepted by the encoder for a single frame. */
export type FrameSource = Uint8Array | Uint8ClampedArray;

/** Error diffusion / ordered dithering strategies supported by the encoder. */
export type DitherMode = false | "floyd-steinberg" | "atkinson" | "ordered";

/** One frame handed to the encoder. */
export interface EncodeFrame {
  /** `width * height * 4` RGBA bytes for the whole logical screen. */
  data: FrameSource;
  /**
   * Frame duration in milliseconds. Rounded to the GIF's 10ms resolution, and
   * capped at the 655,350 ms the format can hold.
   */
  delay?: number;
  /** Override the encoder-wide disposal method for this frame. */
  disposal?: DisposalMethod;
  /**
   * Palette to use for this frame as packed RGB triplets, at most 256 colors.
   * Skips quantization entirely, which is the fastest path.
   */
  palette?: Uint8Array;
}

/** Options shared by {@link encodeGif} and {@link GifEncoder}. */
export interface EncodeOptions {
  /** Logical screen width in pixels. */
  width: number;
  /** Logical screen height in pixels. */
  height: number;
  /**
   * How many extra times the animation repeats. `0` (the default) loops
   * forever; a negative value writes no loop block at all. Capped at 65,535.
   */
  loop?: number;
  /** Maximum palette size, 2 to 256. Defaults to 256. */
  maxColors?: number;
  /** Dithering strategy. Defaults to `false`. */
  dither?: DitherMode;
  /** Strength of the error diffusion, 0 to 1. Defaults to 1. */
  ditherStrength?: number;
  /**
   * `"local"` (the default) quantizes every frame on its own, which looks
   * best. `"global"` builds one palette from the first frames and reuses it,
   * which is smaller and faster.
   */
  palette?: "local" | "global";
  /** A fixed palette as packed RGB triplets. Disables quantization. */
  fixedPalette?: Uint8Array;
  /**
   * Shrink each frame to the rectangle that changed and mark untouched pixels
   * transparent. Defaults to `true`, and is a large size win on animations.
   */
  optimize?: boolean;
  /** Alpha below this value becomes transparent. 0 to 255, defaults to 128. */
  alphaThreshold?: number;
  /**
   * Whether the animation carries real transparency. GIF can only express one
   * fully transparent color, and the disposal method needed to make a pixel
   * transparent again is incompatible with cross-frame optimization, so this
   * has to be decided for the animation as a whole rather than per frame.
   *
   * {@link encodeGif} detects it by scanning every frame. {@link GifEncoder}
   * cannot look ahead, so it infers it from the first frame unless you say.
   * When it is on, every frame is written full-size with
   * {@link Disposal.RestoreBackground} and `optimize` has no effect.
   */
  transparent?: boolean;
  /** Default disposal method for frames. Defaults to {@link Disposal.None}. */
  disposal?: DisposalMethod;
  /** Written into a comment extension block, as UTF-8. */
  comment?: string;
}

/** Everything {@link encodeGif} needs. */
export interface EncodeInput extends EncodeOptions {
  /** The frames to encode, in display order. */
  frames: EncodeFrame[];
}
