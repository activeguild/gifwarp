# Changelog

## 0.1.1

- LZW decoding picks between two implementations by how well the frame compressed: a copy-based
  one that emits each dictionary entry as a single run out of the output, and the classic
  stack-based one, which stays faster on incompressible frames. On a 500x500 20-frame animation
  `composeFrames` goes from 41.4 ms to 29.7 ms.
- `npm run bench` builds first, instead of failing on a missing `dist/`.

## 0.1.0

First release.

- Decoder: `parseGif`, `decodeFrames`, `decodeFrameIterator`, `decodeGif`, `readGifInfo`.
- Compositor: `composeFrames`, `composeFrameIterator`, `GifCompositor`, applying GIF disposal methods.
- Encoder: `encodeGif` and `GifEncoder`, with median-cut quantization, local or global palettes,
  Floyd–Steinberg / Atkinson / ordered dithering, and cross-frame optimization.
- Building blocks exported on their own: `lzwDecode`, `lzwEncode`, `deinterlace`, `packPalette`,
  `applyPalette`, `quantize`, `PaletteMapper`, `remap`.
- Zero runtime dependencies; ESM, CJS and TypeScript declarations.
