import type { DecodedFrame, ScreenMagic } from "@/types/screen";
import { decodeRgb565BE, encodeRgb565BE, packAmkBinary } from "./amkCodec";
import { wasmOptimizeFrameSequence } from "./wasmOptimizer";

export interface FlashOptimizeOptions {
  /** Perceptual similarity threshold in % (0 = bit-exact dedup, 1.5-6% merges near-identical frames). */
  similarityThreshold: number;
  /** Target max FPS (0 = keep original timing). */
  targetFps: number;
  /** Motion-aware keyframe budget (0 or >= frameCount = unlimited). */
  maxFrames: number;
  /** Auto-detect & cut hidden 2×/3×/4× repeating animation cycles losslessly. */
  autoLoopTrim?: boolean;
  /** Trim start frame (0-based inclusive). */
  trimStart: number;
  /** Trim end frame (0-based inclusive). */
  trimEnd: number;
  /** Playback speed multiplier (0.5 - 2.0). */
  speed: number;
  /** Optional RGB565 Floyd-Steinberg dithering (off preserves crisp flat regions). */
  dither: boolean;
}

export interface FlashOptimizeResult {
  binary: Uint8Array;
  frames: DecodedFrame[];
  originalBytes: number;
  optimizedBytes: number;
  savedBytes: number;
  savedPercent: number;
  originalFrameCount: number;
  outputFrameCount: number;
  mergedSimilarCount: number;
  motionPrunedCount: number;
  loopTrimmedCount: number;
  usedWasm: boolean;
  durationSec: number;
  effectiveFps: number;
  estimatedUploadSec: number;
}

/**
 * Fallback perceptual MAD (0..100%) if Wasm is still initializing.
 */
function frameDiffPercentFallback(a: ImageData, b: ImageData): number {
  const da = a.data;
  const db = b.data;
  const len = Math.min(da.length, db.length);
  if (len === 0) return 0;

  const step = len > 128 * 128 * 4 ? 8 : 4;
  let sum = 0;
  let samples = 0;

  for (let i = 0; i < len; i += step) {
    const dr = Math.abs(da[i] - db[i]);
    const dg = Math.abs(da[i + 1] - db[i + 1]);
    const dbv = Math.abs(da[i + 2] - db[i + 2]);
    sum += (dr * 3 + dg * 6 + dbv) / 10;
    samples++;
  }

  return samples > 0 ? (sum / (samples * 255)) * 100 : 0;
}

/**
 * Helper: converts a target file size in KB into the exact maximum `.CRS` frame count
 * for a given screen resolution (`20B header + N * (2B delay + W*H*2 RGB565)`).
 */
export function maxFramesForTargetKB(targetKB: number, width: number, height: number): number {
  const frameBytes = 2 + width * height * 2;
  const budgetBytes = Math.max(frameBytes + 20, Math.round(targetKB * 1024));
  return Math.max(1, Math.min(255, Math.floor((budgetBytes - 20) / frameBytes)));
}

/**
 * 4-stage Rust WebAssembly optimizer for oversized AMK `.CRS` keyboard flash animations:
 * 1. Automatic repeating-loop cycle trimming (50-75% lossless cut on multi-loop animations)
 * 2. Noise-gated spatial-block perceptual similarity deduplication
 * 3. Target FPS resampling (duration-preserving)
 * 4. Cumulative-distortion minimum-error keyframe collapse (fits strict KB/frame budgets)
 */
export function optimizeAmkFrames(
  sourceFrames: DecodedFrame[],
  width: number,
  height: number,
  magic: ScreenMagic,
  originalBytes: number,
  options: FlashOptimizeOptions,
  measuredSpeedBps = 14_500,
): FlashOptimizeResult {
  if (sourceFrames.length === 0) {
    throw new Error("无可用动画帧");
  }

  const start = Math.max(0, Math.min(sourceFrames.length - 1, options.trimStart));
  const end = Math.max(
    start,
    Math.min(
      sourceFrames.length - 1,
      options.trimEnd >= 0 ? options.trimEnd : sourceFrames.length - 1,
    ),
  );

  interface WorkFrame {
    imageData: ImageData;
    delay: number;
  }

  const trimmed: WorkFrame[] = sourceFrames.slice(start, end + 1).map((f) => ({
    imageData: f.imageData,
    delay: Math.max(20, Math.round((f.delay || 100) / Math.max(0.25, options.speed))),
  }));

  const budget = options.maxFrames > 0 ? Math.min(255, options.maxFrames) : 255;
  const autoLoopTrim = options.autoLoopTrim ?? true;

  let working: WorkFrame[] = [];
  let mergedSimilarCount = 0;
  let motionPrunedCount = 0;
  let loopTrimmedCount = 0;
  let usedWasm = false;

  const wasmRes = wasmOptimizeFrameSequence(
    trimmed.map((w) => w.imageData.data),
    trimmed.map((w) => w.delay),
    true,
    options.similarityThreshold,
    options.targetFps,
    budget,
    autoLoopTrim,
  );

  if (wasmRes) {
    usedWasm = true;
    mergedSimilarCount = wasmRes.mergedSimilarCount;
    motionPrunedCount = wasmRes.motionPrunedCount;
    loopTrimmedCount = wasmRes.loopTrimmedCount;
    working = wasmRes.indices.map((origIdx, k) => ({
      imageData: trimmed[origIdx].imageData,
      delay: wasmRes.delays[k],
    }));
  } else {
    // Seamless JS fallback
    working = trimmed;
    if (working.length > 1) {
      const deduped: WorkFrame[] = [working[0]];
      for (let i = 1; i < working.length; i++) {
        const prev = deduped[deduped.length - 1];
        const curr = working[i];
        const diff = frameDiffPercentFallback(prev.imageData, curr.imageData);
        if (diff <= options.similarityThreshold) {
          prev.delay = Math.min(60000, prev.delay + curr.delay);
          mergedSimilarCount++;
        } else {
          deduped.push({ imageData: curr.imageData, delay: curr.delay });
        }
      }
      working = deduped;
    }

    if (options.targetFps > 0 && working.length > 1) {
      const minInterval = Math.round(1000 / options.targetFps);
      const fpsFiltered: WorkFrame[] = [];
      let accDelay = 0;
      let kept: WorkFrame | null = null;

      for (const item of working) {
        if (!kept) {
          kept = { imageData: item.imageData, delay: item.delay };
          accDelay = item.delay;
        } else if (accDelay < minInterval) {
          kept.delay = Math.min(60000, kept.delay + item.delay);
          accDelay += item.delay;
        } else {
          fpsFiltered.push(kept);
          kept = { imageData: item.imageData, delay: item.delay };
          accDelay = item.delay;
        }
      }
      if (kept) fpsFiltered.push(kept);
      working = fpsFiltered;
    }

    while (working.length > budget && working.length > 1) {
      let minScore = Infinity;
      let dropIdx = 1;
      for (let i = 0; i < working.length; i++) {
        if (i === 0 && working.length > 2) continue;
        const prevIdx = (i - 1 + working.length) % working.length;
        const nextIdx = (i + 1) % working.length;
        const dPrev = frameDiffPercentFallback(working[prevIdx].imageData, working[i].imageData);
        const dNext = frameDiffPercentFallback(working[i].imageData, working[nextIdx].imageData);
        const score = Math.min(dPrev, dNext) * (0.65 + Math.min(2, working[i].delay / 150));
        if (score < minScore) {
          minScore = score;
          dropIdx = i;
        }
      }
      const removed = working.splice(dropIdx, 1)[0];
      const absorbIdx = Math.max(0, dropIdx - 1);
      working[absorbIdx].delay = Math.min(60000, working[absorbIdx].delay + removed.delay);
      motionPrunedCount++;
    }
  }

  // Encode surviving frames to RGB565 Big-Endian (Wasm-accelerated) & pack `.CRS`
  const rawAmkFrames = working.map((w) => ({
    delay: w.delay,
    data: encodeRgb565BE(w.imageData.data, width, height, options.dither),
  }));

  const binary = packAmkBinary(rawAmkFrames, width, height, magic);
  const previewFrames: DecodedFrame[] = rawAmkFrames.map((f) => ({
    delay: f.delay,
    imageData: decodeRgb565BE(f.data, width, height),
  }));

  const totalMs = rawAmkFrames.reduce((sum, f) => sum + f.delay, 0);
  const durationSec = totalMs / 1000;
  const effectiveFps = durationSec > 0 ? rawAmkFrames.length / durationSec : 0;
  const savedBytes = Math.max(0, originalBytes - binary.length);
  const savedPercent =
    originalBytes > 0 ? Math.max(0, Math.round((1 - binary.length / originalBytes) * 100)) : 0;

  return {
    binary,
    frames: previewFrames,
    originalBytes,
    optimizedBytes: binary.length,
    savedBytes,
    savedPercent,
    originalFrameCount: sourceFrames.length,
    outputFrameCount: rawAmkFrames.length,
    mergedSimilarCount,
    motionPrunedCount,
    loopTrimmedCount,
    usedWasm,
    durationSec,
    effectiveFps,
    estimatedUploadSec: Math.max(0.5, binary.length / Math.max(1000, measuredSpeedBps)),
  };
}
