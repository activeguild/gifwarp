/**
 * Compares gifcodec against the libraries people actually reach for today:
 * gifuct-js for decoding and gifenc for encoding.
 *
 *   npm run build && npm run bench
 *
 * Drop your own .gif files into bench/fixtures/ to benchmark them too.
 */
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import gifencModule from "gifenc";
import omggif from "omggif";
import { decompressFrames, parseGIF } from "gifuct-js";
import {
  GifCompositor,
  composeFrames,
  decodeFrameIterator,
  decodeFrames,
  encodeGif,
  parseGif,
} from "../dist/index.js";

// gifenc ships CJS and ESM builds whose default export nests differently.
const gifenc = gifencModule.GIFEncoder ? gifencModule : gifencModule.default;
const { GifReader } = omggif;

/** omggif composites as it decodes, so it lines up with our composeFrames. */
function omggifCompose(bytes) {
  const reader = new GifReader(bytes);
  const canvas = new Uint8Array(reader.width * reader.height * 4);
  const frames = [];
  for (let i = 0; i < reader.numFrames(); i++) {
    reader.decodeAndBlitFrameRGBA(i, canvas);
    frames.push(canvas.slice());
  }
  return frames;
}
const here = dirname(fileURLToPath(import.meta.url));

/**
 * Times each iteration separately and reports the median.
 *
 * The mean is not usable here: implementations that allocate arrays of arrays
 * hand the garbage collector enough work that single runs vary by 4x depending
 * on the state of the heap, which would let the benchmark say whatever the
 * author wanted it to.
 */
function time(label, iterations, fn) {
  fn(); // Warm up the JIT before measuring.
  const samples = [];
  for (let i = 0; i < iterations; i++) {
    const start = process.hrtime.bigint();
    fn();
    samples.push(Number(process.hrtime.bigint() - start) / 1e6);
  }
  samples.sort((a, b) => a - b);
  return {
    label,
    ms: samples[samples.length >> 1],
    best: samples[0],
    worst: samples[samples.length - 1],
  };
}

function report(rows) {
  const width = Math.max(...rows.map((row) => row.label.length));
  const baseline = rows[0].ms;
  for (const row of rows) {
    const speedup = baseline / row.ms;
    const suffix = row === rows[0] ? "" : `  ${speedup.toFixed(2)}x`;
    const spread = `${row.best.toFixed(1)}–${row.worst.toFixed(1)}`;
    console.log(
      `  ${row.label.padEnd(width)}  ${row.ms.toFixed(2).padStart(8)} ms` +
        `  (${spread.padStart(13)})${suffix}`,
    );
  }
}

function smoothFrame(width, height, phase) {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = (y * width + x) * 4;
      rgba[p] = 128 + 127 * Math.sin((x / width) * 6 + phase * 0.3);
      rgba[p + 1] = 128 + 127 * Math.sin((y / height) * 6 + phase * 0.2);
      rgba[p + 2] = 128 + 127 * Math.sin(((x + y) / (width + height)) * 8 + phase * 0.4);
      rgba[p + 3] = 255;
    }
  }
  return rgba;
}

function noisyFrame(width, height, phase) {
  const rgba = new Uint8ClampedArray(width * height * 4);
  let state = (phase + 1) * 2654435761;
  for (let i = 0; i < width * height; i++) {
    state = (state * 1664525 + 1013904223) >>> 0;
    rgba[i * 4] = state & 0xff;
    rgba[i * 4 + 1] = (state >>> 8) & 0xff;
    rgba[i * 4 + 2] = (state >>> 16) & 0xff;
    rgba[i * 4 + 3] = 255;
  }
  return rgba;
}

function buildWithGifenc(width, height, frames, { sharedPalette = false } = {}) {
  const encoder = gifenc.GIFEncoder();
  // Quantizing once and reusing the palette is the idiomatic gifenc pattern and
  // much faster than per-frame quantization, so both are measured.
  const shared = sharedPalette ? gifenc.quantize(frames[0], 256) : null;
  for (const frame of frames) {
    const palette = shared ?? gifenc.quantize(frame, 256);
    const indices = gifenc.applyPalette(frame, palette);
    encoder.writeFrame(indices, width, height, { palette, delay: 40 });
  }
  encoder.finish();
  return encoder.bytes();
}

// Typed array payloads live outside the JS heap, so counting heapUsed alone
// would flatter us and undercount nothing on the array-of-arrays side.
const sink = [];

function usedBytes() {
  const usage = process.memoryUsage();
  return usage.heapUsed + usage.arrayBuffers;
}

/** Memory actually retained by a decode, measured only when gc is exposed. */
function measureRetained(fn) {
  if (typeof global.gc !== "function") return null;
  sink.length = 0;
  global.gc();
  const before = usedBytes();
  sink.push(fn());
  global.gc();
  const retained = usedBytes() - before;
  sink.length = 0;
  return retained;
}

function benchmarkDecode(name, bytes) {
  const info = parseGif(bytes);
  console.log(
    `\n${name} — ${info.width}x${info.height}, ${info.frames.length} frames, ${(bytes.length / 1024).toFixed(0)} KB`,
  );

  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  // Enough samples for the median to be meaningful even when a garbage
  // collection lands in the middle of one of them.
  const iterations = bytes.length > 8_000_000 ? 7 : 15;

  report([
    time("gifuct-js  decompressFrames(patch)", iterations, () =>
      decompressFrames(parseGIF(buffer), true),
    ),
    time("omggif     decodeAndBlitFrameRGBA ", iterations, () => omggifCompose(bytes)),
    time("gifcodec   composeFrames          ", iterations, () => composeFrames(bytes)),
    time("gifcodec   decodeFrames(rgba)     ", iterations, () => decodeFrames(bytes)),
    time("gifcodec   decodeFrames(indices)  ", iterations, () =>
      decodeFrames(bytes, { rgba: false }),
    ),
  ]);

  // omggif blits frames onto a canvas but leaves disposal to its caller, so the
  // outputs are only comparable when no frame asks for disposal.
  if (info.frames.every((frame) => frame.disposal <= 1)) {
    const ours = composeFrames(bytes);
    const theirs = omggifCompose(bytes);
    let differing = 0;
    for (let f = 0; f < ours.length; f++) {
      for (let i = 0; i < ours[f].rgba.length; i++) {
        if (ours[f].rgba[i] !== theirs[f][i]) differing++;
      }
    }
    console.log(`  composited output vs omggif: ${differing} differing bytes`);
  } else {
    console.log("  composited output vs omggif: skipped, this file uses disposal");
  }

  // Time to first frame is what a viewer actually waits for. The lazy path is
  // a couple of milliseconds, small enough that one unlucky collection would
  // dominate a short run, so it gets more samples.
  report([
    time("gifuct-js  first frame            ", iterations, () =>
      decompressFrames(parseGIF(buffer), true).at(0),
    ),
    time("gifcodec   first frame (lazy)     ", iterations * 4, () =>
      decodeFrameIterator(bytes).next(),
    ),
  ]);

  const ourBytes = measureRetained(() => decodeFrames(bytes));
  const theirBytes = measureRetained(() => decompressFrames(parseGIF(buffer), true));
  if (ourBytes !== null && theirBytes !== null) {
    const mb = (value) => `${(value / 1024 / 1024).toFixed(1)} MB`;
    console.log(
      `  heap retained: gifuct-js ${mb(theirBytes)}, gifcodec ${mb(ourBytes)}` +
        `  ${(theirBytes / ourBytes).toFixed(2)}x less`,
    );
  } else {
    console.log("  heap retained: run with --expose-gc to measure");
  }
}

function benchmarkEncode(name, width, height, frames) {
  console.log(`\n${name} — ${width}x${height}, ${frames.length} frames`);
  const inputs = frames.map((data) => ({ data, delay: 40 }));

  const rows = [
    time("gifenc     quantize per frame     ", 3, () => buildWithGifenc(width, height, frames)),
    time("gifenc     palette reused         ", 3, () =>
      buildWithGifenc(width, height, frames, { sharedPalette: true }),
    ),
    time("gifcodec   encodeGif              ", 3, () => encodeGif({ width, height, frames: inputs })),
    time("gifcodec   encodeGif(global)      ", 3, () =>
      encodeGif({ width, height, palette: "global", frames: inputs }),
    ),
    time("gifcodec   encodeGif(no optimize) ", 3, () =>
      encodeGif({ width, height, optimize: false, frames: inputs }),
    ),
  ];
  report(rows);

  // Speed means nothing without the quality it was bought at, so decode each
  // encoder's output back and measure how far it drifted from the source.
  const variants = [
    ["gifenc   quantize per frame ", buildWithGifenc(width, height, frames)],
    ["gifenc   palette reused     ", buildWithGifenc(width, height, frames, { sharedPalette: true })],
    ["gifcodec local              ", encodeGif({ width, height, frames: inputs })],
    ["gifcodec global             ", encodeGif({ width, height, palette: "global", frames: inputs })],
    [
      "gifcodec local + FS dither  ",
      encodeGif({ width, height, dither: "floyd-steinberg", frames: inputs }),
    ],
  ];

  console.log("  quality of the round trip:");
  for (const [label, bytes] of variants) {
    const decoded = composeFrames(bytes);
    let squared = 0;
    let samples = 0;
    for (let f = 0; f < frames.length; f++) {
      const source = frames[f];
      const result = decoded[f].rgba;
      for (let i = 0; i < source.length; i += 4) {
        for (let c = 0; c < 3; c++) {
          const delta = source[i + c] - result[i + c];
          squared += delta * delta;
          samples++;
        }
      }
    }
    const psnr = 10 * Math.log10((255 * 255) / (squared / samples));
    console.log(
      `    ${label}  PSNR ${psnr.toFixed(2).padStart(6)} dB` +
        `  ${(bytes.length / 1024).toFixed(0).padStart(4)} KB`,
    );
  }
}

// Fixtures come from gifenc where it is quick, and from our own encoder for
// the noisy case, where a third-party quantizer would take minutes to build
// input we are not measuring anyway.
const smooth = Array.from({ length: 20 }, (_, i) => smoothFrame(500, 500, i));
const noisy = Array.from({ length: 15 }, (_, i) => noisyFrame(400, 300, i));

benchmarkDecode("smooth 500x500", buildWithGifenc(500, 500, smooth));
benchmarkDecode(
  "noisy 400x300 (worst case for LZW)",
  encodeGif({
    width: 400,
    height: 300,
    optimize: false,
    frames: noisy.map((data) => ({ data, delay: 40 })),
  }),
);

benchmarkEncode(
  "smooth 320x240",
  320,
  240,
  [0, 1, 2, 3, 4, 5, 6, 7].map((i) => smoothFrame(320, 240, i)),
);

let fixtures = [];
try {
  fixtures = readdirSync(join(here, "fixtures")).filter((file) => file.endsWith(".gif"));
} catch {
  // No fixtures directory: synthetic benchmarks only.
}
for (const file of fixtures) {
  benchmarkDecode(file, new Uint8Array(readFileSync(join(here, "fixtures", file))));
}

// Keep the compositor referenced so tree shaking never removes the import.
void GifCompositor;
