# Changelog

## Unreleased

- Decoder: resource limits (`limits` option, `DEFAULT_DECODE_LIMITS`) on input size, screen and
  frame pixel counts, frame count and total decoded pixels, checked before any pixel buffer is
  allocated. Files over the defaults now throw `GifError`; pass `Infinity` to lift a limit.
- Decoder: stricter structure checks — only `GIF87a` / `GIF89a` headers, Graphics Control Extension
  block size 4, LZW minimum code size 2–8, and bounds checks on descriptors and extensions.
- Decoder: a file that ends inside a frame's image data is accepted and flagged with
  `RawFrame.truncated` (also when it stops inside a sub-block, which used to throw);
  `ParsedGif.truncated` reports a missing trailer. `allowTruncated: false` makes either throw.
- Decoder: typed-array views with a non-zero `byteOffset` (e.g. a `Uint8ClampedArray` view) are
  read from their own offset instead of the start of the backing buffer.
- Compositor: frames with negative offsets, or overhanging any edge, are clipped correctly, and
  disposal uses the same clipped rectangle.
- Encoder: with a full 256-color palette and transparency, opaque pixels are no longer mapped onto
  the transparent index 255. `PaletteMapper` takes an optional `excludedIndex`. Palettes passed as
  `fixedPalette` or per-frame `palette` must hold 1–256 whole RGB triplets.

## 0.1.0

First release.

- Decoder: `parseGif`, `decodeFrames`, `decodeFrameIterator`, `decodeGif`, `readGifInfo`.
- Compositor: `composeFrames`, `composeFrameIterator`, `GifCompositor`, applying GIF disposal methods.
- Encoder: `encodeGif` and `GifEncoder`, with median-cut quantization, local or global palettes,
  Floyd–Steinberg / Atkinson / ordered dithering, and cross-frame optimization.
- Building blocks exported on their own: `lzwDecode`, `lzwEncode`, `deinterlace`, `packPalette`,
  `applyPalette`, `quantize`, `PaletteMapper`, `remap`.
- LZW decoding picks between two implementations by how well the frame compressed: a copy-based
  one that emits each dictionary entry as a single run out of the output, and the classic
  stack-based one, which stays faster on incompressible frames.
- Zero runtime dependencies; ESM, CJS and TypeScript declarations.
