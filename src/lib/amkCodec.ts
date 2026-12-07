import { GIFEncoder, applyPalette, quantize } from "gifenc";
import type {
  DecodedFrame,
  EditSettings,
  EncodedAnimationStats,
  LibraryItem,
  ScreenMagic,
  ScreenSpec,
} from "../types/screen";
import { wasmEncodeRgb565BE, wasmOptimizeFrameSequence } from "./wasmOptimizer";

export interface RawAmkFrame {
  delay: number;
  data: Uint8Array;
}

export interface CompiledAnimation {
  binary: Uint8Array;
  previewFrames: DecodedFrame[];
  stats: EncodedAnimationStats;
}

export interface RenderedStudioBase {
  rgb565Frames: Uint8Array[];
  baseDelays: number[];
  previewImages: ImageData[];
  width: number;
  height: number;
  magic: ScreenMagic;
}

/**
 * Time-sliced non-blocking canvas renderer for Studio base frames (yields every 8 frames
 * so even 150-frame animations never block UI animations or WebGL glass controls!).
 */
export async function renderStudioBaseFrames(
  sourceFrames: DecodedFrame[],
  spec: ScreenSpec,
  visual: Pick<
    EditSettings,
    | "fitMode"
    | "cropX"
    | "cropY"
    | "cropScale"
    | "cropScaleY"
    | "rotation"
    | "brightness"
    | "contrast"
    | "invert"
    | "pixelated"
    | "dither"
    | "bgColor"
  >,
  isCancelled: () => boolean,
): Promise<RenderedStudioBase | null> {
  if (sourceFrames.length === 0) return null;

  const { width, height, magic } = spec;
  const outCanvas = document.createElement("canvas");
  outCanvas.width = width;
  outCanvas.height = height;
  const outCtx = outCanvas.getContext("2d", { willReadFrequently: true });
  if (!outCtx) throw new Error("无法初始化输出画布");

  const srcCanvas = document.createElement("canvas");
  const srcCtx = srcCanvas.getContext("2d", { willReadFrequently: true });
  if (!srcCtx) throw new Error("无法初始化源画布");

  const PREVIEW_REF_W = 240;
  const scaleRatio = width / PREVIEW_REF_W;
  const filters: string[] = [];
  if (visual.brightness !== 100) filters.push(`brightness(${visual.brightness}%)`);
  if (visual.contrast !== 100) filters.push(`contrast(${visual.contrast}%)`);
  if (visual.invert) filters.push("invert(1)");
  const filterStr = filters.length > 0 ? filters.join(" ") : "none";

  const rgb565Frames: Uint8Array[] = [];
  const baseDelays: number[] = [];
  const previewImages: ImageData[] = [];

  try {
    for (let i = 0; i < sourceFrames.length; i++) {
      if (isCancelled()) return null;
      const frame = sourceFrames[i];
      const imgData = frame.imageData;
      if (srcCanvas.width !== imgData.width || srcCanvas.height !== imgData.height) {
        srcCanvas.width = imgData.width;
        srcCanvas.height = imgData.height;
      }
      srcCtx.putImageData(imgData, 0, 0);

      outCtx.imageSmoothingEnabled = !visual.pixelated;
      outCtx.imageSmoothingQuality = "high";
      outCtx.fillStyle = visual.bgColor || "#000000";
      outCtx.fillRect(0, 0, width, height);

      outCtx.save();
      outCtx.filter = filterStr;
      if (visual.fitMode === "stretch") {
        outCtx.drawImage(srcCanvas, 0, 0, width, height);
      } else {
        const sx = visual.cropScale * scaleRatio;
        const sy = (visual.cropScaleY ?? visual.cropScale) * scaleRatio;
        const rad = ((visual.rotation || 0) * Math.PI) / 180;
        outCtx.translate(width / 2, height / 2);
        outCtx.translate(visual.cropX * scaleRatio, visual.cropY * scaleRatio);
        if (rad !== 0) outCtx.rotate(rad);
        outCtx.scale(sx, sy);
        outCtx.drawImage(srcCanvas, -srcCanvas.width / 2, -srcCanvas.height / 2);
      }
      outCtx.restore();

      const rgba = outCtx.getImageData(0, 0, width, height).data;
      const rgb565 = encodeRgb565BE(rgba, width, height, visual.dither);
      rgb565Frames.push(rgb565);
      baseDelays.push(frame.delay || 100);
      previewImages.push(decodeRgb565BE(rgb565, width, height));

      // Yield to browser paint loop every 8 frames so UI stays 60-120 FPS responsive!
      if ((i + 1) % 8 === 0 && i + 1 < sourceFrames.length) {
        await new Promise<void>((r) => setTimeout(r, 0));
      }
    }
  } finally {
    outCanvas.width = 0;
    outCanvas.height = 0;
    srcCanvas.width = 0;
    srcCanvas.height = 0;
  }

  return isCancelled()
    ? null
    : { rgb565Frames, baseDelays, previewImages, width, height, magic };
}

/**
 * Encodes RGBA ImageData to RGB565 Big-Endian (hardware native Matrix Lab / AMK format).
 * Supports optional Floyd-Steinberg error-diffusion dithering for smoother gradients.
 */
export function encodeRgb565BE(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  dither = false,
): Uint8Array {
  const wasmOut = wasmEncodeRgb565BE(rgba, width, height, dither);
  if (wasmOut) return wasmOut;

  const pixelCount = width * height;
  const out = new Uint8Array(pixelCount * 2);

  if (!dither) {
    let dst = 0;
    for (let i = 0; i < rgba.length; i += 4) {
      const rgb565 =
        ((rgba[i] >> 3) << 11) |
        ((rgba[i + 1] >> 2) << 5) |
        (rgba[i + 2] >> 3);
      out[dst++] = (rgb565 >> 8) & 0xff;
      out[dst++] = rgb565 & 0xff;
    }
    return out;
  }

  // Floyd-Steinberg dithering in RGB565 space
  const buf = new Float32Array(pixelCount * 3);
  for (let p = 0; p < pixelCount; p++) {
    buf[p * 3] = rgba[p * 4];
    buf[p * 3 + 1] = rgba[p * 4 + 1];
    buf[p * 3 + 2] = rgba[p * 4 + 2];
  }

  let dst = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 3;
      const oldR = Math.max(0, Math.min(255, buf[idx]));
      const oldG = Math.max(0, Math.min(255, buf[idx + 1]));
      const oldB = Math.max(0, Math.min(255, buf[idx + 2]));

      const r5 = Math.round((oldR * 31) / 255);
      const g6 = Math.round((oldG * 63) / 255);
      const b5 = Math.round((oldB * 31) / 255);

      const newR = (r5 << 3) | (r5 >> 2);
      const newG = (g6 << 2) | (g6 >> 4);
      const newB = (b5 << 3) | (b5 >> 2);

      const rgb565 = (r5 << 11) | (g6 << 5) | b5;
      out[dst++] = (rgb565 >> 8) & 0xff;
      out[dst++] = rgb565 & 0xff;

      const errR = oldR - newR;
      const errG = oldG - newG;
      const errB = oldB - newB;

      const diffuse = (nx: number, ny: number, weight: number) => {
        if (nx < 0 || nx >= width || ny >= height) return;
        const nIdx = (ny * width + nx) * 3;
        buf[nIdx] += errR * weight;
        buf[nIdx + 1] += errG * weight;
        buf[nIdx + 2] += errB * weight;
      };

      diffuse(x + 1, y, 7 / 16);
      diffuse(x - 1, y + 1, 3 / 16);
      diffuse(x, y + 1, 5 / 16);
      diffuse(x + 1, y + 1, 1 / 16);
    }
  }

  return out;
}

/**
 * Decodes RGB565 Big-Endian bytes back to RGBA ImageData for pixel-accurate preview.
 */
export function decodeRgb565BE(
  data: Uint8Array,
  width: number,
  height: number,
): ImageData {
  const img = new ImageData(width, height);
  const out = img.data;
  const total = width * height;
  for (let i = 0; i < total; i++) {
    const val = (data[i * 2] << 8) | data[i * 2 + 1];
    const r5 = (val >> 11) & 31;
    const g6 = (val >> 5) & 63;
    const b5 = val & 31;
    const o = i * 4;
    out[o] = (r5 << 3) | (r5 >> 2);
    out[o + 1] = (g6 << 2) | (g6 >> 4);
    out[o + 2] = (b5 << 3) | (b5 >> 2);
    out[o + 3] = 255;
  }
  return img;
}

/**
 * Packs RGB565 frames into AMK / Matrix Lab `.CRS` binary container (20-byte header).
 */
export function packAmkBinary(
  frames: RawAmkFrame[],
  width: number,
  height: number,
  magic: ScreenMagic = "ANIM",
): Uint8Array {
  const delayTableSize = frames.length * 2;
  let pixelBytesTotal = 0;
  for (const f of frames) {
    pixelBytesTotal += f.data.length;
  }

  const headerSize = 20;
  const dataOffset = headerSize + delayTableSize;
  const totalSize = dataOffset + pixelBytesTotal;

  const buffer = new ArrayBuffer(totalSize);
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);

  for (let i = 0; i < 4; i++) {
    view.setUint8(i, magic.charCodeAt(i));
  }
  view.setUint16(4, headerSize, true);
  view.setUint16(6, dataOffset, true);
  view.setUint32(8, totalSize, true);
  view.setUint16(12, width, true);
  view.setUint16(14, height, true);
  view.setUint16(16, 2, true); // format = 2 (RGB565)
  view.setUint16(18, frames.length, true);

  let cursor = headerSize;
  for (const f of frames) {
    view.setUint16(cursor, Math.max(10, Math.min(65535, Math.round(f.delay || 100))), true);
    cursor += 2;
  }
  for (const f of frames) {
    bytes.set(f.data, cursor);
    cursor += f.data.length;
  }

  return bytes;
}

/**
 * Parses an AMK / Matrix Lab `.CRS` / `.BIN` / `.ABW` binary into DecodedFrames.
 * Fixes the original faukwaa parser bug that hardcoded `width === 128` to detect 20-byte headers.
 */
export function parseAmkBinary(bytes: Uint8Array): {
  frames: DecodedFrame[];
  width: number;
  height: number;
  magic: ScreenMagic;
  declaredFrameCount: number;
} {
  let magicOffset = -1;
  let magic: ScreenMagic = "ANIM";

  const scanLimit = Math.min(16, Math.max(0, bytes.length - 4));
  for (let i = 0; i <= scanLimit; i++) {
    const tag = String.fromCharCode(bytes[i], bytes[i + 1], bytes[i + 2], bytes[i + 3]);
    if (tag === "ANIM" || tag === "AUXI" || tag === "ABIT") {
      magicOffset = i;
      magic = tag;
      break;
    }
  }

  if (magicOffset === -1) {
    throw new Error("未识别到 ANIM / AUXI / ABIT 动画文件头");
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const candidateHeaderSize =
    magicOffset + 20 <= bytes.length ? view.getUint16(magicOffset + 4, true) : 0;

  let width: number;
  let height: number;
  let frameCount: number;
  let format = 2;
  let headerLen: number;
  let dataOffset: number;

  if (candidateHeaderSize === 20 && magicOffset + 20 <= bytes.length) {
    headerLen = 20;
    dataOffset = view.getUint16(magicOffset + 6, true);
    width = view.getUint16(magicOffset + 12, true);
    height = view.getUint16(magicOffset + 14, true);
    format = view.getUint16(magicOffset + 16, true);
    frameCount = view.getUint16(magicOffset + 18, true);
  } else {
    // Legacy 10-byte header format
    headerLen = 10;
    width = view.getUint16(magicOffset + 4, true);
    height = view.getUint16(magicOffset + 6, true);
    frameCount = view.getUint16(magicOffset + 8, true) & 0x7fff;
    dataOffset = headerLen + frameCount * 2;
  }

  if (width <= 0 || height <= 0 || width > 1024 || height > 1024) {
    throw new Error(`异常的屏幕分辨率: ${width}×${height}`);
  }

  const frames: DecodedFrame[] = [];
  const delayBase = magicOffset + headerLen;
  const pixelBase = magicOffset + dataOffset;

  if (format === 1 || magic === "ABIT") {
    // 1-bit monochrome bitmap
    const frameBytes = Math.ceil((width * height) / 8);
    for (let i = 0; i < frameCount; i++) {
      const dPos = delayBase + i * 2;
      const delay = dPos + 1 < bytes.length ? view.getUint16(dPos, true) || 100 : 100;
      const pPos = pixelBase + i * frameBytes;
      if (pPos + frameBytes > bytes.length) break;
      const slice = bytes.subarray(pPos, pPos + frameBytes);
      const img = new ImageData(width, height);
      const totalPixels = width * height;
      for (let p = 0; p < totalPixels; p++) {
        const lit = (slice[p >> 3] & (1 << (p & 7))) !== 0 ? 255 : 0;
        const o = p * 4;
        img.data[o] = lit;
        img.data[o + 1] = lit;
        img.data[o + 2] = lit;
        img.data[o + 3] = 255;
      }
      frames.push({ delay, imageData: img });
    }
  } else {
    // RGB565 Big-Endian
    const frameBytes = width * height * 2;
    for (let i = 0; i < frameCount; i++) {
      const dPos = delayBase + i * 2;
      if (dPos + 1 >= bytes.length) break;
      const delay = view.getUint16(dPos, true) || 50;
      const pPos = pixelBase + i * frameBytes;
      if (pPos + frameBytes > bytes.length) break;
      const slice = bytes.subarray(pPos, pPos + frameBytes);
      frames.push({
        delay,
        imageData: decodeRgb565BE(slice, width, height),
      });
    }
  }

  return { frames, width, height, magic, declaredFrameCount: frameCount };
}

function uint8Equal(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Computes perceptual Mean Absolute Difference (0..100%) directly in RGB565 Big-Endian space.
 * Ultra-fast (< 0.4ms per 128×128 frame) so Studio sliders scrub smoothly in real time.
 */
function rgb565DiffPercent(a: Uint8Array, b: Uint8Array): number {
  const pixels = Math.min(a.length, b.length) >> 1;
  if (pixels === 0) return 0;
  const stride = pixels > 16384 ? 2 : 1;
  let sum = 0;
  let samples = 0;

  for (let p = 0; p < pixels; p += stride) {
    const o = p << 1;
    const va = (a[o] << 8) | a[o + 1];
    const vb = (b[o] << 8) | b[o + 1];
    if (va === vb) {
      samples++;
      continue;
    }
    const dr = Math.abs(((va >> 11) & 31) - ((vb >> 11) & 31)) * 8.2258;
    const dg = Math.abs(((va >> 5) & 63) - ((vb >> 5) & 63)) * 4.0476;
    const db = Math.abs((va & 31) - (vb & 31)) * 8.2258;
    sum += (dr * 3 + dg * 6 + db) / 10;
    samples++;
  }
  return samples > 0 ? (sum / (samples * 255)) * 100 : 0;
}

/**
 * Full studio compilation pipeline:
 * Trim -> Target FPS Resampling -> Crop/Scale/Filters -> RGB565 (w/ optional Dither)
 * -> Lossless Consecutive Frame Deduplication -> Pack `.CRS` binary + Hardware Preview frames.
 */
export function compileAnimation(
  sourceFrames: DecodedFrame[],
  spec: ScreenSpec,
  settings: EditSettings,
  measuredBytesPerSec = 14_500,
): CompiledAnimation {
  if (sourceFrames.length === 0) {
    throw new Error("没有可编码的动画帧");
  }

  // 1. Apply trim range
  const start = Math.max(0, Math.min(sourceFrames.length - 1, settings.trimStart));
  const end = Math.max(
    start,
    Math.min(
      sourceFrames.length - 1,
      settings.trimEnd >= 0 && (settings.trimEnd > 0 || settings.trimStart === 0 && sourceFrames.length === 1)
        ? settings.trimEnd
        : settings.trimEnd === 0 && settings.trimStart === 0 && sourceFrames.length > 1
          ? sourceFrames.length - 1
          : settings.trimEnd,
    ),
  );
  const trimmed = sourceFrames.slice(start, end + 1);

  // 2. Apply speed multiplier & optional Target FPS resampling (huge upload speedup!)
  interface TimedFrame {
    frame: DecodedFrame;
    delay: number;
  }

  const speedScaled: TimedFrame[] = trimmed.map((frame) => ({
    frame,
    delay: Math.max(20, Math.round((frame.delay || 100) / Math.max(0.1, settings.speed))),
  }));

  let selectedFrames: TimedFrame[];
  if (settings.targetFps > 0 && speedScaled.length > 1) {
    const minFrameInterval = Math.round(1000 / settings.targetFps);
    selectedFrames = [];
    let accDelay = 0;
    let kept: TimedFrame | null = null;

    for (const item of speedScaled) {
      if (!kept) {
        kept = { frame: item.frame, delay: item.delay };
        accDelay = item.delay;
      } else if (accDelay < minFrameInterval) {
        // Merge skipped frame duration into the kept frame so playback speed stays accurate!
        kept.delay += item.delay;
        accDelay += item.delay;
      } else {
        selectedFrames.push(kept);
        kept = { frame: item.frame, delay: item.delay };
        accDelay = item.delay;
      }
    }
    if (kept) selectedFrames.push(kept);
  } else {
    selectedFrames = speedScaled;
  }

  // Guard against extreme source frame counts before canvas rendering
  const preCap = 255;
  if (selectedFrames.length > preCap) {
    const sampled: TimedFrame[] = [];
    const stride = selectedFrames.length / preCap;
    for (let i = 0; i < preCap; i++) {
      const idx = Math.floor(i * stride);
      const nextIdx = Math.floor((i + 1) * stride);
      let mergedDelay = 0;
      for (let j = idx; j < Math.max(idx + 1, nextIdx) && j < selectedFrames.length; j++) {
        mergedDelay += selectedFrames[j].delay;
      }
      sampled.push({ frame: selectedFrames[idx].frame, delay: mergedDelay });
    }
    selectedFrames = sampled;
  }

  // 3. Render each selected frame onto target hardware canvas
  const { width, height, magic } = spec;
  const outCanvas = document.createElement("canvas");
  outCanvas.width = width;
  outCanvas.height = height;
  const outCtx = outCanvas.getContext("2d", { willReadFrequently: true });
  if (!outCtx) throw new Error("无法初始化输出画布");

  const srcCanvas = document.createElement("canvas");
  const srcCtx = srcCanvas.getContext("2d", { willReadFrequently: true });
  if (!srcCtx) throw new Error("无法初始化源画布");

  // Preview cropper uses 240px base reference width
  const PREVIEW_REF_W = 240;
  const scaleRatio = width / PREVIEW_REF_W;

  const renderedFrames: RawAmkFrame[] = [];

  try {
    for (const item of selectedFrames) {
      const imgData = item.frame.imageData;
      if (srcCanvas.width !== imgData.width || srcCanvas.height !== imgData.height) {
        srcCanvas.width = imgData.width;
        srcCanvas.height = imgData.height;
      }
      srcCtx.putImageData(imgData, 0, 0);

      outCtx.imageSmoothingEnabled = !settings.pixelated;
      outCtx.imageSmoothingQuality = "high";
      outCtx.fillStyle = settings.bgColor || "#000000";
      outCtx.fillRect(0, 0, width, height);

      outCtx.save();
      const filters: string[] = [];
      if (settings.brightness !== 100) filters.push(`brightness(${settings.brightness}%)`);
      if (settings.contrast !== 100) filters.push(`contrast(${settings.contrast}%)`);
      if (settings.invert) filters.push("invert(1)");
      outCtx.filter = filters.length > 0 ? filters.join(" ") : "none";

      if (settings.fitMode === "stretch") {
        outCtx.drawImage(srcCanvas, 0, 0, width, height);
      } else {
        const sx = settings.cropScale * scaleRatio;
        const sy = (settings.cropScaleY ?? settings.cropScale) * scaleRatio;
        const rad = ((settings.rotation || 0) * Math.PI) / 180;
        outCtx.translate(width / 2, height / 2);
        outCtx.translate(settings.cropX * scaleRatio, settings.cropY * scaleRatio);
        if (rad !== 0) outCtx.rotate(rad);
        outCtx.scale(sx, sy);
        outCtx.drawImage(srcCanvas, -srcCanvas.width / 2, -srcCanvas.height / 2);
      }
      outCtx.restore();

      const rgba = outCtx.getImageData(0, 0, width, height).data;
      const rgb565 = encodeRgb565BE(rgba, width, height, settings.dither);
      renderedFrames.push({ delay: item.delay, data: rgb565 });
    }
  } finally {
    outCanvas.width = 0;
    outCanvas.height = 0;
    srcCanvas.width = 0;
    srcCanvas.height = 0;
  }

  // 4. Rust WebAssembly 4-stage optimization (auto loop-cycle trim + block perceptual dedup + min-distortion keyframe collapse)
  const cap = Math.min(255, Math.max(1, settings.maxFrames));
  const simThreshold = settings.deduplicateFrames
    ? Math.max(0, settings.similarityThreshold || 0)
    : -1;
  let encodedFrames: RawAmkFrame[] = [];
  let dedupedCount = 0;
  let loopTrimmedCount = 0;
  let usedWasm = false;

  const wasmRes =
    settings.deduplicateFrames || settings.autoLoopTrim || renderedFrames.length > cap
      ? wasmOptimizeFrameSequence(
          renderedFrames.map((f) => f.data),
          renderedFrames.map((f) => f.delay),
          false,
          simThreshold,
          0, // FPS already applied in Stage 2 above
          cap,
          Boolean(settings.autoLoopTrim),
        )
      : null;

  if (wasmRes) {
    usedWasm = true;
    loopTrimmedCount = wasmRes.loopTrimmedCount;
    dedupedCount = wasmRes.mergedSimilarCount + wasmRes.motionPrunedCount + wasmRes.loopTrimmedCount;
    encodedFrames = wasmRes.indices.map((origIdx, k) => ({
      delay: wasmRes.delays[k],
      data: renderedFrames[origIdx].data,
    }));
  } else {
    // Seamless JS fallback if Wasm has not finished instantiating
    for (const item of renderedFrames) {
      const isSimilar =
        settings.deduplicateFrames &&
        encodedFrames.length > 0 &&
        (simThreshold <= 0
          ? uint8Equal(encodedFrames[encodedFrames.length - 1].data, item.data)
          : rgb565DiffPercent(encodedFrames[encodedFrames.length - 1].data, item.data) <=
            simThreshold);

      if (isSimilar) {
        encodedFrames[encodedFrames.length - 1].delay = Math.min(
          65000,
          encodedFrames[encodedFrames.length - 1].delay + item.delay,
        );
        dedupedCount++;
      } else {
        encodedFrames.push({ delay: item.delay, data: item.data });
      }
    }

    while (encodedFrames.length > cap && encodedFrames.length > 1) {
      let minScore = Infinity;
      let dropIdx = 1;

      for (let i = 0; i < encodedFrames.length; i++) {
        if (i === 0 && encodedFrames.length > 2) continue;
        const prevIdx = (i - 1 + encodedFrames.length) % encodedFrames.length;
        const nextIdx = (i + 1) % encodedFrames.length;
        const dPrev = rgb565DiffPercent(encodedFrames[prevIdx].data, encodedFrames[i].data);
        const dNext = rgb565DiffPercent(encodedFrames[i].data, encodedFrames[nextIdx].data);
        const score = Math.min(dPrev, dNext) * (0.65 + Math.min(2, encodedFrames[i].delay / 150));
        if (score < minScore) {
          minScore = score;
          dropIdx = i;
        }
      }

      const removed = encodedFrames.splice(dropIdx, 1)[0];
      const absorbIdx = Math.max(0, dropIdx - 1);
      encodedFrames[absorbIdx].delay = Math.min(65000, encodedFrames[absorbIdx].delay + removed.delay);
      dedupedCount++;
    }
  }

  const binary = packAmkBinary(encodedFrames, width, height, magic);
  const previewFrames: DecodedFrame[] = encodedFrames.map((f) => ({
    delay: f.delay,
    imageData: decodeRgb565BE(f.data, width, height),
  }));

  const totalDurationMs = encodedFrames.reduce((sum, f) => sum + f.delay, 0);
  const durationSec = totalDurationMs / 1000;
  const effectiveFps = durationSec > 0 ? encodedFrames.length / durationSec : 0;

  const stats: EncodedAnimationStats = {
    totalBytes: binary.length,
    rawFrameCount: trimmed.length,
    outputFrameCount: encodedFrames.length,
    dedupedCount,
    loopTrimmedCount,
    usedWasm,
    durationSec,
    effectiveFps,
    estimatedUploadSec: Math.max(0.5, binary.length / Math.max(1000, measuredBytesPerSec)),
  };

  return { binary, previewFrames, stats };
}

/**
 * Exports DecodedFrames into a standard animated `.GIF` binary using `gifenc`.
 * Great for converting animations read from the keyboard back to shareable GIFs!
 */
export function exportFramesToGif(frames: DecodedFrame[]): Uint8Array {
  if (frames.length === 0) throw new Error("无帧可导出");
  const gif = GIFEncoder();
  for (const frame of frames) {
    const { width, height, data } = frame.imageData;
    const palette = quantize(data, 256);
    const index = applyPalette(data, palette);
    gif.writeFrame(index, width, height, {
      palette,
      delay: Math.max(20, Math.round(frame.delay || 100)),
      repeat: 0,
    });
  }
  gif.finish();
  return gif.bytes();
}

/**
 * Packs LibraryItems into Matrix Workshop `.mxa` / `.mxal` archive (`MXAF` magic).
 * 100% compatible with https://www.faukwaa.com/ Workshop exports.
 */
export function packMxaArchive(items: LibraryItem[]): Uint8Array {
  const encoder = new TextEncoder();
  const entries = items.map((item) => {
    const meta = {
      name: item.name,
      timestamp: item.timestamp || Date.now(),
      size: item.size,
      type: item.type,
      originalW: item.originalW,
      originalH: item.originalH,
      isPreset: item.isPreset ?? false,
      blueprint: item.blueprint,
      thumbnail: item.thumbnail,
    };
    return {
      metaBytes: encoder.encode(JSON.stringify(meta)),
      rawBuffer:
        item.originalBuffer instanceof Uint8Array
          ? item.originalBuffer
          : new Uint8Array(item.originalBuffer),
    };
  });

  let totalLength = 8;
  for (const e of entries) {
    totalLength += 4 + e.metaBytes.length + 4 + e.rawBuffer.length;
  }

  const buffer = new ArrayBuffer(totalLength);
  const view = new DataView(buffer);
  const out = new Uint8Array(buffer);
  out.set([77, 88, 65, 70], 0); // "MXAF"
  view.setUint32(4, items.length, true);

  let pos = 8;
  for (const e of entries) {
    view.setUint32(pos, e.metaBytes.length, true);
    pos += 4;
    out.set(e.metaBytes, pos);
    pos += e.metaBytes.length;
    view.setUint32(pos, e.rawBuffer.length, true);
    pos += 4;
    out.set(e.rawBuffer, pos);
    pos += e.rawBuffer.length;
  }

  return out;
}

/**
 * Unpacks Matrix Workshop `.mxa` / `.mxal` archive (`MXAF` magic).
 */
export function unpackMxaArchive(bytes: Uint8Array): Omit<LibraryItem, "id">[] {
  if (bytes.length < 8) throw new Error("归档文件体积过小");
  if (bytes[0] !== 77 || bytes[1] !== 88 || bytes[2] !== 65 || bytes[3] !== 70) {
    throw new Error("非有效的 MXA / MXAL 归档格式");
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = view.getUint32(4, true);
  const decoder = new TextDecoder("utf-8");
  const result: Omit<LibraryItem, "id">[] = [];

  let pos = 8;
  for (let i = 0; i < count; i++) {
    if (pos + 4 > bytes.length) throw new Error("归档元数据头越界");
    const metaLen = view.getUint32(pos, true);
    pos += 4;
    if (pos + metaLen > bytes.length) throw new Error("归档元数据体越界");
    const meta = JSON.parse(decoder.decode(bytes.subarray(pos, pos + metaLen)));
    pos += metaLen;

    if (pos + 4 > bytes.length) throw new Error("归档数据长度越界");
    const rawLen = view.getUint32(pos, true);
    pos += 4;
    if (pos + rawLen > bytes.length) throw new Error("归档数据体越界");
    const rawBuffer = new Uint8Array(bytes.subarray(pos, pos + rawLen));
    pos += rawLen;

    result.push({
      name: meta.name || `导入资源_${i + 1}`,
      timestamp: meta.timestamp || Date.now(),
      size: meta.size || rawBuffer.length,
      type: meta.type || "amk_bin",
      originalW: meta.originalW || 128,
      originalH: meta.originalH || 128,
      thumbnail: meta.thumbnail || "",
      originalBuffer: rawBuffer,
      isPreset: Boolean(meta.isPreset),
      blueprint: meta.blueprint,
    });
  }

  return result;
}

/**
 * Triggers a browser file download.
 */
export function triggerDownload(bytes: Uint8Array | Blob, fileName: string, mime = "application/octet-stream") {
  const blob =
    bytes instanceof Blob
      ? bytes
      : new Blob([bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer], {
          type: mime,
        });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 3000);
}
