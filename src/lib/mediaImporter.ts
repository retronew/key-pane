import type { DecodedFrame } from "../types/screen";
import { parseAmkBinary } from "./amkCodec";
import { decodeGifFrames } from "./gifDecoder";

export interface DecodedMediaResult {
  frames: DecodedFrame[];
  width: number;
  height: number;
  mediaType: string;
  truncatedWarning?: string;
}

export function generateThumbnail(imageData: ImageData): string {
  const canvas = document.createElement("canvas");
  canvas.width = 128;
  canvas.height = 128;
  const ctx = canvas.getContext("2d");
  if (!ctx) return "";

  ctx.fillStyle = "#09090b";
  ctx.fillRect(0, 0, 128, 128);

  const src = document.createElement("canvas");
  src.width = imageData.width;
  src.height = imageData.height;
  src.getContext("2d")?.putImageData(imageData, 0, 0);

  const scale = Math.min(128 / imageData.width, 128 / imageData.height);
  const dw = imageData.width * scale;
  const dh = imageData.height * scale;
  ctx.imageSmoothingEnabled = true;
  ctx.drawImage(src, (128 - dw) / 2, (128 - dh) / 2, dw, dh);

  const url = canvas.toDataURL("image/jpeg", 0.84);
  canvas.width = 0;
  canvas.height = 0;
  src.width = 0;
  src.height = 0;
  return url;
}

/**
 * Extracts frames from an MP4 / WebM video file natively in browser.
 * Caps at 120 frames (or ~10s at 12fps) so browser memory & flash stay crisp.
 */
async function decodeVideoFrames(
  bytes: Uint8Array,
  mimeType: string,
  sampleFps = 12,
  maxFrames = 120,
  onProgress?: (percent: number) => void,
): Promise<DecodedMediaResult> {
  const blob = new Blob(
    [bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer],
    { type: mimeType || "video/mp4" },
  );
  const url = URL.createObjectURL(blob);
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.preload = "auto";
  video.src = url;

  const canvas = document.createElement("canvas");
  try {
    await new Promise<void>((resolve, reject) => {
      video.onloadedmetadata = () => resolve();
      video.onerror = () => reject(new Error("浏览器无法解码该视频格式"));
    });

    const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 3;
    const vw = video.videoWidth || 256;
    const vh = video.videoHeight || 256;
    // Scale down large HD videos to <= 320px max side during extraction for fast smooth editing
    const downScale = Math.min(1, 320 / Math.max(vw, vh));
    const outW = Math.max(16, Math.round(vw * downScale));
    const outH = Math.max(16, Math.round(vh * downScale));

    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) throw new Error("无法创建视频帧画布");

    const stepSec = 1 / sampleFps;
    const totalNeeded = Math.min(maxFrames, Math.max(1, Math.floor(duration * sampleFps)));
    const delayMs = Math.round(1000 / sampleFps);
    const frames: DecodedFrame[] = [];

    for (let i = 0; i < totalNeeded; i++) {
      const targetTime = Math.min(duration - 0.01, i * stepSec);
      await new Promise<void>((resolve) => {
        const onSeeked = () => {
          video.removeEventListener("seeked", onSeeked);
          resolve();
        };
        video.addEventListener("seeked", onSeeked);
        video.currentTime = targetTime;
      });

      ctx.fillStyle = "#000000";
      ctx.fillRect(0, 0, outW, outH);
      ctx.drawImage(video, 0, 0, outW, outH);
      frames.push({
        delay: delayMs,
        imageData: ctx.getImageData(0, 0, outW, outH),
      });

      onProgress?.(Math.round(((i + 1) / totalNeeded) * 100));
    }

    const truncatedWarning =
      duration * sampleFps > maxFrames
        ? `视频较长，已自动按 ${sampleFps} FPS 采样前 ${maxFrames} 帧（约 ${(maxFrames / sampleFps).toFixed(1)} 秒）`
        : undefined;

    return {
      frames,
      width: outW,
      height: outH,
      mediaType: mimeType || "video/mp4",
      truncatedWarning,
    };
  } finally {
    URL.revokeObjectURL(url);
    video.removeAttribute("src");
    video.load();
    canvas.width = 0;
    canvas.height = 0;
  }
}

async function decodeStaticImage(
  bytes: Uint8Array,
  mimeType: string,
): Promise<DecodedMediaResult> {
  const blob = new Blob(
    [bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer],
    { type: mimeType || "image/png" },
  );
  const url = URL.createObjectURL(blob);
  const img = new Image();
  const canvas = document.createElement("canvas");

  try {
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error("图片损坏或格式不受支持"));
      img.src = url;
    });

    const w = img.naturalWidth;
    const h = img.naturalHeight;
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) throw new Error("无法创建图片画布");

    ctx.drawImage(img, 0, 0);
    return {
      frames: [{ delay: 1000, imageData: ctx.getImageData(0, 0, w, h) }],
      width: w,
      height: h,
      mediaType: mimeType || "image/png",
    };
  } finally {
    URL.revokeObjectURL(url);
    canvas.width = 0;
    canvas.height = 0;
  }
}

export function detectMediaType(bytes: Uint8Array, fileName = "", mime = ""): string {
  const ext = fileName.split(".").pop()?.toLowerCase() ?? "";
  if (
    ext === "crs" ||
    ext === "anim" ||
    ext === "bin" ||
    ext === "abw" ||
    mime === "amk_bin"
  ) {
    return "amk_bin";
  }
  // Check magic bytes for AMK binary
  if (bytes.length >= 4) {
    const tag = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
    if (tag === "ANIM" || tag === "AUXI" || tag === "ABIT") return "amk_bin";
    if (tag === "GIF8") return "image/gif";
  }
  if (mime === "image/gif" || ext === "gif") return "image/gif";
  if (mime.startsWith("video/") || ext === "mp4" || ext === "webm" || ext === "mov") {
    return mime.startsWith("video/") ? mime : `video/${ext === "mov" ? "mp4" : ext}`;
  }
  return mime || "image/png";
}

export async function decodeMediaBuffer(
  bytes: Uint8Array,
  mediaType: string,
  onProgress?: (percent: number) => void,
): Promise<DecodedMediaResult> {
  if (mediaType === "amk_bin") {
    const parsed = parseAmkBinary(bytes);
    onProgress?.(100);
    return {
      frames: parsed.frames,
      width: parsed.width,
      height: parsed.height,
      mediaType: "amk_bin",
    };
  }

  if (mediaType === "image/gif") {
    const decoded = await decodeGifFrames(bytes, 255, onProgress);
    return {
      frames: decoded.frames,
      width: decoded.width,
      height: decoded.height,
      mediaType: "image/gif",
      truncatedWarning:
        decoded.totalRawFrames > 255
          ? `GIF 原始共 ${decoded.totalRawFrames} 帧，已自动截取前 255 帧以符合硬件限制`
          : undefined,
    };
  }

  if (mediaType.startsWith("video/")) {
    return decodeVideoFrames(bytes, mediaType, 12, 120, onProgress);
  }

  const res = await decodeStaticImage(bytes, mediaType);
  onProgress?.(100);
  return res;
}
