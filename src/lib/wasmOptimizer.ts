import { MATRIX_OPTIMIZER_WASM_BASE64 } from "./wasm/matrixOptimizerWasm";

interface MatrixWasmExports extends WebAssembly.Exports {
  memory: WebAssembly.Memory;
  ensure_scratch(neededBytes: number): number;
  bytes_equal(ptrA: number, ptrB: number, byteLen: number): number;
  rgba_perceptual_diff(ptrA: number, ptrB: number, byteLen: number, stepBytes: number): number;
  rgb565_perceptual_diff(
    ptrA: number,
    ptrB: number,
    pixelCount: number,
    pixelStride: number,
  ): number;
  encode_rgb565_be(rgbaPtr: number, outPtr: number, pixelCount: number): void;
  encode_rgb565_be_dither(
    rgbaPtr: number,
    outPtr: number,
    errBufPtr: number,
    width: number,
    height: number,
  ): void;
  detect_loop_cycle(
    framesPtr: number,
    frameCount: number,
    frameBytes: number,
    isRgba: number,
    tolerancePct: number,
  ): number;
  optimize_frame_sequence(
    framesPtr: number,
    inDelaysPtr: number,
    frameCount: number,
    frameBytes: number,
    isRgba: number,
    similarityThreshold: number,
    targetFps: number,
    maxFrames: number,
    autoLoopTrim: number,
    outIndices: number,
    outDelays: number,
    outStats: number,
  ): number;
  find_best_loop_segment(
    framesPtr: number,
    frameCount: number,
    frameBytes: number,
    isRgba: number,
    minLen: number,
    maxLen: number,
    outResult: number,
  ): number;
}

export interface WasmGoldenLoopResult {
  start: number;
  end: number;
  seamDiff: number;
}

export interface WasmSequenceOptimizeResult {
  indices: number[];
  delays: number[];
  mergedSimilarCount: number;
  motionPrunedCount: number;
  loopTrimmedCount: number;
}

let wasmExports: MatrixWasmExports | null = null;
let initPromise: Promise<boolean> | null = null;
const readyListeners = new Set<() => void>();

function align4(n: number): number {
  return (n + 3) & ~3;
}

function decodeBase64ToBytes(base64: string): ArrayBuffer {
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes.buffer;
}

async function loadWasmBytes(preloadedBytes?: ArrayBuffer): Promise<ArrayBuffer> {
  if (preloadedBytes) return preloadedBytes;
  return decodeBase64ToBytes(MATRIX_OPTIMIZER_WASM_BASE64);
}

/**
 * Instantiates the Rust WebAssembly optimization kernel (7 KB).
 * Safe to call multiple times; resolves to `true` when Wasm acceleration is active.
 */
export function initWasmOptimizer(preloadedBytes?: ArrayBuffer): Promise<boolean> {
  if (wasmExports) return Promise.resolve(true);
  if (initPromise && !preloadedBytes) return initPromise;

  initPromise = (async () => {
    try {
      if (typeof WebAssembly === "undefined") return false;
      const bytes = await loadWasmBytes(preloadedBytes);
      const { instance } = await WebAssembly.instantiate(bytes, {});
      wasmExports = instance.exports as MatrixWasmExports;
      for (const cb of readyListeners) cb();
      readyListeners.clear();
      return true;
    } catch (err) {
      if (typeof window !== "undefined") {
        console.warn("[KeyPane] WebAssembly optimizer unavailable, using JS fallback:", err);
      }
      return false;
    }
  })();

  return initPromise;
}

export function isWasmOptimizerReady(): boolean {
  return wasmExports !== null;
}

export function onWasmOptimizerReady(cb: () => void): () => void {
  if (wasmExports) {
    cb();
    return () => {};
  }
  readyListeners.add(cb);
  return () => {
    readyListeners.delete(cb);
  };
}

// Kick off eager non-blocking Wasm instantiation on module import (completes in ~2-4ms in browser)
void initWasmOptimizer();

/**
 * WebAssembly-accelerated RGBA8888 -> RGB565 Big-Endian encoder (with optional Floyd-Steinberg dithering).
 * Returns null if Wasm is not yet initialized so callers can fall back to JS seamlessly.
 */
export function wasmEncodeRgb565BE(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  dither: boolean,
): Uint8Array | null {
  const w = wasmExports;
  if (!w) return null;

  const pixelCount = width * height;
  const rgbaBytes = pixelCount * 4;
  const outBytes = pixelCount * 2;
  const errBytes = dither ? pixelCount * 3 * 4 : 0;

  const outOffset = align4(rgbaBytes);
  const errOffset = align4(outOffset + outBytes);
  const needed = errOffset + errBytes;

  const base = w.ensure_scratch(needed);
  if (base === 0) return null;

  const memU8 = new Uint8Array(w.memory.buffer);
  memU8.set(rgba.subarray(0, rgbaBytes), base);

  if (dither) {
    w.encode_rgb565_be_dither(base, base + outOffset, base + errOffset, width, height);
  } else {
    w.encode_rgb565_be(base, base + outOffset, pixelCount);
  }

  return new Uint8Array(w.memory.buffer, base + outOffset, outBytes).slice();
}

/**
 * Runs the full 4-stage Rust WebAssembly animation compression pipeline in a single Wasm call:
 * 1. Automatic repeating-loop cycle trimming (50-75% lossless cut on multi-loop GIFs!)
 * 2. Noise-gated spatial-block perceptual similarity deduplication
 * 3. Target FPS resampling (duration-preserving)
 * 4. Cumulative-distortion min-error keyframe collapse (fits strict frame / KB budgets)
 */
export function wasmOptimizeFrameSequence(
  frameBuffers: Array<Uint8Array | Uint8ClampedArray>,
  delays: number[],
  isRgba: boolean,
  similarityThreshold: number,
  targetFps: number,
  maxFrames: number,
  autoLoopTrim = true,
): WasmSequenceOptimizeResult | null {
  const w = wasmExports;
  if (!w || frameBuffers.length === 0) return null;

  const frameCount = frameBuffers.length;
  const frameBytes = frameBuffers[0].byteLength;
  if (frameBytes === 0) return null;

  const framesTotal = frameCount * frameBytes;
  const inDelaysOffset = align4(framesTotal);
  const outIndicesOffset = align4(inDelaysOffset + frameCount * 4);
  const outDelaysOffset = align4(outIndicesOffset + frameCount * 4);
  const outStatsOffset = align4(outDelaysOffset + frameCount * 4);
  const needed = outStatsOffset + 16;

  const base = w.ensure_scratch(needed);
  if (base === 0) return null;

  const memU8 = new Uint8Array(w.memory.buffer);
  for (let i = 0; i < frameCount; i++) {
    memU8.set(frameBuffers[i].subarray(0, frameBytes), base + i * frameBytes);
  }

  const inDelaysView = new Uint32Array(w.memory.buffer, base + inDelaysOffset, frameCount);
  for (let i = 0; i < frameCount; i++) {
    inDelaysView[i] = Math.max(20, Math.round(delays[i] || 100));
  }

  const kept = w.optimize_frame_sequence(
    base,
    base + inDelaysOffset,
    frameCount,
    frameBytes,
    isRgba ? 1 : 0,
    similarityThreshold,
    Math.max(0, Math.round(targetFps)),
    Math.max(1, Math.min(255, Math.round(maxFrames))),
    autoLoopTrim ? 1 : 0,
    base + outIndicesOffset,
    base + outDelaysOffset,
    base + outStatsOffset,
  );

  // Re-create typed views after Wasm call (safe against any memory growth)
  const outIndicesView = new Uint32Array(w.memory.buffer, base + outIndicesOffset, kept);
  const outDelaysView = new Uint32Array(w.memory.buffer, base + outDelaysOffset, kept);
  const outStatsView = new Uint32Array(w.memory.buffer, base + outStatsOffset, 3);

  return {
    indices: Array.from(outIndicesView),
    delays: Array.from(outDelaysView),
    mergedSimilarCount: outStatsView[0],
    motionPrunedCount: outStatsView[1],
    loopTrimmedCount: outStatsView[2],
  };
}

/**
 * Searches for the optimal short seamless loop `[start..=end]` inside a longer animation
 * using the Rust WebAssembly perceptual similarity kernel.
 */
export function wasmFindGoldenLoop(
  frameBuffers: Array<Uint8Array | Uint8ClampedArray>,
  isRgba: boolean,
  minLen = 6,
  maxLen = 22,
): WasmGoldenLoopResult | null {
  const w = wasmExports;
  if (!w || frameBuffers.length < 4) return null;

  const frameCount = frameBuffers.length;
  const frameBytes = frameBuffers[0].byteLength;
  if (frameBytes === 0) return null;

  const framesTotal = frameCount * frameBytes;
  const outResultOffset = align4(framesTotal);
  const needed = outResultOffset + 16;

  const base = w.ensure_scratch(needed);
  if (base === 0) return null;

  const memU8 = new Uint8Array(w.memory.buffer);
  for (let i = 0; i < frameCount; i++) {
    memU8.set(frameBuffers[i].subarray(0, frameBytes), base + i * frameBytes);
  }

  const found = w.find_best_loop_segment(
    base,
    frameCount,
    frameBytes,
    isRgba ? 1 : 0,
    Math.max(4, Math.round(minLen)),
    Math.min(frameCount, Math.max(4, Math.round(maxLen))),
    base + outResultOffset,
  );
  if (found === 0) return null;

  const resView = new Uint32Array(w.memory.buffer, base + outResultOffset, 3);
  return {
    start: resView[0],
    end: resView[1],
    seamDiff: resView[2] / 100,
  };
}
