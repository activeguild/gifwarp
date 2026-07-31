# Changelog

## 0.1.0

First release.

- Decoder: `parseGif`, `decodeFrames`, `decodeFrameIterator`, `decodeGif`, `readGifInfo`.
- Compositor: `composeFrames`, `composeFrameIterator`, `GifCompositor`, applying GIF disposal methods.
- Encoder: `encodeGif` and `GifEncoder`, with median-cut quantization, local or global palettes,
  Floyd–Steinberg / Atkinson / ordered dithering, and cross-frame optimization.
- Building blocks exported on their own: `lzwDecode`, `lzwEncode`, `deinterlace`, `packPalette`,
  `applyPalette`, `quantize`, `PaletteMapper`, `remap`.
- Zero runtime dependencies; ESM, CJS and TypeScript declarations.
