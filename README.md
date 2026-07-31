# gifcodec

The fastest GIF encoder and decoder for JavaScript. Zero dependencies, TypeScript types, ESM and CJS.

- **Decodes 1.7–4.5x faster than gifuct-js**, and gets you the first frame ~20–50x sooner through lazy decoding.
- **Encodes without the usual quantizer tax** — a full animation in one call, or frame by frame as they arrive.
- **Composites for you.** GIF frames are patches, not pictures. `composeFrames` applies the disposal rules so you do not have to.
- **Typed arrays everywhere.** Pixels, palettes and patches are all `ArrayBuffer`-backed, so they transfer to a Worker at zero copy cost.

```sh
npm install gifcodec
```

## Decoding

```ts
import { decodeFrames, composeFrames, readGifInfo } from "gifcodec";

const bytes = new Uint8Array(await file.arrayBuffer());

readGifInfo(bytes);
// { width, height, frameCount, duration, loopCount, isAnimated, hasTransparency }

const frames = decodeFrames(bytes);
// Each frame: { left, top, width, height, delay, disposal, pixels, rgba, colorTable }

const screens = composeFrames(bytes);
// Each frame: full logical-screen RGBA, disposal methods already applied
```

Painting an animation onto a canvas is the compositor plus a timer:

```ts
import { composeFrameIterator, parseGif } from "gifcodec";

const gif = parseGif(bytes);
const context = canvas.getContext("2d")!;

for (const frame of composeFrameIterator(gif)) {
  context.putImageData(new ImageData(frame.rgba, gif.width, gif.height), 0, 0);
  await new Promise((resolve) => setTimeout(resolve, frame.delay || 100));
}
```

`composeFrameIterator` decodes lazily, so the first frame is on screen before the rest of the file has been touched. Its `rgba` is the compositor's own buffer and is overwritten on each step — pass `{ copy: true }` if you need to keep frames around.

To skip the intermediate RGBA entirely and work with palette indices:

```ts
for (const frame of decodeFrameIterator(bytes, { rgba: false, reuseBuffers: true })) {
  // frame.pixels is one palette index per pixel, valid until the next iteration
}
```

## Encoding

```ts
import { encodeGif } from "gifcodec";

const gif = encodeGif({
  width: 320,
  height: 240,
  frames: [
    { data: rgbaFrame0, delay: 40 },
    { data: rgbaFrame1, delay: 40 },
  ],
});
```

`data` is `width * height * 4` RGBA bytes for the whole screen — the same layout `ctx.getImageData()` gives you. The encoder crops each frame to the rectangle that changed and marks untouched pixels transparent, which is where most of the size saving in an animation comes from.

When frames arrive over time, stream them instead so nothing has to be held in memory:

```ts
import { GifEncoder } from "gifcodec";

const encoder = new GifEncoder({ width, height, maxColors: 128, dither: "floyd-steinberg" });
for await (const frame of capture()) {
  encoder.addFrame(frame.data, { delay: 40 });
}
const gif = encoder.finish();
```

### Options that matter

| Option | Default | What it does |
| --- | --- | --- |
| `maxColors` | `256` | Palette size. Lower is smaller and faster. |
| `palette` | `"local"` | `"global"` quantizes once for the whole animation: smaller files, roughly 2x faster, slightly worse color. |
| `dither` | `false` | `"floyd-steinberg"`, `"atkinson"` or `"ordered"`. Trades banding for noise; costs size. |
| `optimize` | `true` | Crop frames to what changed. Ignored when the animation uses transparency. |
| `loop` | `0` | `0` loops forever, `-1` writes no loop block. |
| `fixedPalette` | — | Supply your own palette and skip quantization entirely. |
| `transparent` | auto | Whether the animation carries real transparency. See below. |

### Transparency

GIF has one fully transparent color and no way to make an already-painted pixel transparent again without a disposal method that rules out cross-frame optimization. That is a property of the format, not of this library, so the choice is made once for the whole animation:

- `encodeGif` scans every frame and turns transparency on if any frame needs it.
- `GifEncoder` cannot look ahead, so it infers it from the first frame. Pass `transparent: true` explicitly if a later frame is the one that needs it.

With transparency on, each frame is written full-size with `Disposal.RestoreBackground` and `optimize` has no effect.

## Benchmarks

Node 22, Linux x64, against `gifuct-js@2.1.2` and `gifenc@1.0.3`. Reproduce with `npm run build && npm run bench`.

**Decode**, 500x500, 20 frames:

| | time | |
| --- | --- | --- |
| gifuct-js `decompressFrames(…, true)` | 113.9 ms | |
| gifcodec `decodeFrames` | 37.2 ms | **3.1x** |
| gifcodec `decodeFrames({ rgba: false })` | 27.2 ms | **4.2x** |
| gifcodec `composeFrames` | 41.9 ms | **2.7x** |
| gifuct-js, first frame only | 110.4 ms | |
| gifcodec `decodeFrameIterator`, first frame | 1.9 ms | **58x** |

Memory retained for the decoded animation: 57.7 MB for gifuct-js, 23.9 MB for gifcodec — **2.4x less**, because indices and patches are typed arrays rather than arrays of arrays.

On deliberately incompressible input (400x300 noise, 2.4 MB) the LZW bit loop dominates and the margin narrows to **1.5–1.8x**, with the first frame still arriving 20x sooner.

**Encode**, 320x240, 8 frames:

| | time | output |
| --- | --- | --- |
| gifenc, quantizing every frame | 3434 ms | 119 KB |
| gifenc, one palette reused | 493 ms | 119 KB |
| gifcodec `encodeGif` | 151 ms | 126 KB |
| gifcodec `encodeGif({ palette: "global" })` | 79 ms | 119 KB |

The gap is almost entirely in quantization. With local palettes gifcodec's output is about 6% larger than gifenc's here; with `palette: "global"` the sizes match. Pick on the axis you care about.

An image whose colors already fit in the palette is encoded exactly — no quantization error, no dithering artifacts, byte-for-byte the same pixels on the way back out.

### When not to use this

If you are decoding in a browser that has `ImageDecoder` (Chrome, Edge, Safari 17+), the platform decodes GIF frames natively and no JavaScript decoder will beat it:

```ts
const decoder = ImageDecoder.isTypeSupported("image/gif")
  ? nativeDecoder(bytes)
  : gifcodecDecoder(bytes);
```

gifcodec is the right choice as the fallback, on the encode side, in Node, in a Worker, or when you need palette indices and frame metadata that `ImageDecoder` does not expose.

## API

### Decoding

- `parseGif(source)` — structure only, no pixels decoded. Frames keep byte ranges into the source.
- `decodeFrames(source, options?)` — every frame at once.
- `decodeFrameIterator(source, options?)` — a generator that decodes on demand. `reuseBuffers: true` shares one scratch buffer per frame.
- `decodeGif(source, options?)` — frames plus file-level metadata.
- `readGifInfo(source)` — dimensions, frame count, duration, loop count, without decompressing anything.
- `composeFrames(source)` / `composeFrameIterator(source, options?)` — full-screen RGBA per frame.
- `GifCompositor` — the compositor on its own, if you are driving decoding yourself.

`source` may be a `Uint8Array`, a `Uint8ClampedArray`, an `ArrayBuffer`, or the result of `parseGif`.

### Encoding

- `encodeGif(input)` — a whole animation in one call.
- `GifEncoder` — `addFrame(data, options?)`, `finish()`, `frameCount`.

### Building blocks

Exported because they are useful on their own: `lzwDecode`, `lzwEncode`, `deinterlace`, `packPalette`, `applyPalette`, `quantize`, `PaletteMapper`, `remap`.

### Errors

Anything malformed throws `GifError`, which carries the byte `offset` the parser reached. Truncated LZW data does not throw — the frame is decoded as far as it goes, since partial GIFs are common in the wild.

## Correctness

The decoder is checked pixel for pixel against gifuct-js on files written by a third-party encoder, including transparent and interlaced ones; the encoder's output is checked by decoding it with gifuct-js as well as with our own decoder. LZW round-trips are fuzzed at every legal code size, including streams long enough to force mid-stream dictionary resets.

## License

MIT
