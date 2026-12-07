export type ScreenMagic = "ANIM" | "AUXI" | "ABIT";

export interface ScreenSpec {
  id: string;
  label: string;
  width: number;
  height: number;
  magic: ScreenMagic;
  source?: "device" | "preset" | "custom";
}

export const SCREEN_PRESETS: ScreenSpec[] = [
  { id: "128x128-anim", label: "128 × 128 (主屏 ANIM)", width: 128, height: 128, magic: "ANIM", source: "preset" },
  { id: "70x40-auxi", label: "70 × 40 (辅助屏 AUXI)", width: 70, height: 40, magic: "AUXI", source: "preset" },
  { id: "160x80-anim", label: "160 × 80 (长条屏 ANIM)", width: 160, height: 80, magic: "ANIM", source: "preset" },
  { id: "240x135-anim", label: "240 × 135 (宽彩屏 ANIM)", width: 240, height: 135, magic: "ANIM", source: "preset" },
  { id: "80x160-anim", label: "80 × 160 (竖屏 ANIM)", width: 80, height: 160, magic: "ANIM", source: "preset" },
];

export interface DeviceConfigJson {
  name?: string;
  vendorId?: string;
  productId?: string;
  matrix_screen?: {
    width?: number | string;
    height?: number | string;
    type?: string;
  };
  amk_aux_display?: {
    width?: number | string;
    height?: number | string;
  };
  amkFeature?: Array<
    | string
    | {
        aux_display_params?: {
          width?: number;
          height?: number;
        };
      }
  >;
}

export interface DeviceFileEntry {
  index: number;
  name: string;
  size: number;
  ext: string;
  isSystem: boolean;
}

export interface TransferProgress {
  phase: "idle" | "opening" | "transferring" | "closing" | "done" | "error" | "cancelled";
  direction: "upload" | "download";
  fileName: string;
  transferredBytes: number;
  totalBytes: number;
  percent: number;
  bytesPerSec: number;
  etaSeconds: number;
  retries: number;
  message: string;
}

export interface DecodedFrame {
  delay: number; // milliseconds
  imageData: ImageData;
}

export type FitMode = "cover" | "contain" | "stretch";

export interface EditSettings {
  fitMode: FitMode;
  cropX: number; // normalized offset in preview canvas pixels (240px reference width)
  cropY: number;
  cropScale: number; // X scale (and uniform scale when cropScaleY is undefined)
  cropScaleY?: number; // Optional independent Y scale when dragging top/bottom edge handles
  rotation: number; // Rotation angle in degrees (-180..180)
  speed: number; // 0.25 - 3.0
  brightness: number; // 50 - 200
  contrast: number; // 50 - 200
  invert: boolean;
  pixelated: boolean; // nearest-neighbor vs smooth scaling
  dither: boolean; // Floyd-Steinberg RGB565 dithering
  bgColor: string; // hex background fill
  targetFps: number; // 0 = original, else cap FPS (e.g. 8, 10, 12, 15, 20)
  deduplicateFrames: boolean; // merge consecutive identical/similar frames
  similarityThreshold: number; // 0 = bit-exact RGB565 dedup, 0.5-8.0% = perceptual MAD merge
  autoLoopTrim: boolean; // auto-detect & cut hidden 2×/3×/4× repeated cycles losslessly
  trimStart: number; // 0-based inclusive frame index
  trimEnd: number; // 0-based inclusive frame index
  maxFrames: number; // motion-aware keyframe budget (hardware max 255)
}

export const DEFAULT_EDIT_SETTINGS: EditSettings = {
  fitMode: "cover",
  cropX: 0,
  cropY: 0,
  cropScale: 1,
  cropScaleY: undefined,
  rotation: 0,
  speed: 1,
  brightness: 100,
  contrast: 100,
  invert: false,
  pixelated: false,
  dither: false,
  bgColor: "#000000",
  targetFps: 0,
  deduplicateFrames: true,
  similarityThreshold: 0,
  autoLoopTrim: true,
  trimStart: 0,
  trimEnd: 0,
  maxFrames: 255,
};

export interface LibraryBlueprint {
  cropX: number;
  cropY: number;
  cropScale: number;
  cropScaleY?: number;
  rotation?: number;
  animSpeed: number;
  animBrightness: number;
  animInverted: boolean;
  animContrast?: number;
  fitMode?: FitMode;
  targetFps?: number;
  deduplicateFrames?: boolean;
  similarityThreshold?: number;
  autoLoopTrim?: boolean;
  maxFrames?: number;
  dither?: boolean;
  pixelated?: boolean;
  bgColor?: string;
}

export interface LibraryOptimizeMeta {
  presetLabel: string; // e.g. "均衡" | "丝滑 VFR" | "轻度" | "极限" | "无缝短循环" | "创作台调参" | "自定义"
  similarityThreshold?: number;
  targetFps?: number;
  maxFrames?: number;
  trimStart?: number;
  trimEnd?: number;
  savedPercent?: number;
}

export interface LibraryItem {
  id: string;
  name: string;
  timestamp: number;
  size: number;
  type: string; // 'image/gif' | 'image/png' | 'image/jpeg' | 'amk_bin' | 'video/mp4' etc.
  originalW: number;
  originalH: number;
  frameCount?: number;
  thumbnail: string;
  originalBuffer: Uint8Array;
  contentHash?: string; // SHA-256 hex digest of originalBuffer for deduplication
  isPreset?: boolean;
  blueprint?: LibraryBlueprint;
  /** Shared group key aggregating an original media item and its optimized/preset variants */
  groupId?: string;
  /** Display title for the card folder group */
  groupName?: string;
  /** Marks this item as an optimized/derived variant rather than the original source */
  isVariant?: boolean;
  /** Compact human-readable tag summarizing optimization params (e.g. "均衡 · 12FPS · -64%") */
  optimizeSummary?: string;
  /** Structured optimization parameters for badge display and inspection */
  optimizeMeta?: LibraryOptimizeMeta;
}

export interface EncodedAnimationStats {
  totalBytes: number;
  rawFrameCount: number;
  outputFrameCount: number;
  dedupedCount: number;
  loopTrimmedCount?: number;
  usedWasm?: boolean;
  durationSec: number;
  effectiveFps: number;
  estimatedUploadSec: number;
}
