import {
  ArrowRight,
  BookmarkPlus,
  Download,
  Pause,
  Play,
  Repeat2,
  Sparkles,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { GlassTabs } from "@/components/liquid-glass";
import {
  GlassDialog,
  GlassDialogClose,
  GlassDialogContent,
  GlassDialogDescription,
  GlassDialogTitle,
} from "@/components/liquid-glass/glass-dialog";
import { AppTooltip } from "@/components/ui/AppTooltip";
import { NumberField } from "@/components/ui/NumberField";
import { triggerDownload } from "@/lib/amkCodec";
import {
  type FlashOptimizeOptions,
  type FlashOptimizeResult,
  maxFramesForTargetKB,
  optimizeAmkFrames,
} from "@/lib/flashOptimizer";
import { formatBytes, formatEta } from "@/lib/format";
import { optimizerWorker } from "@/lib/optimizerWorkerClient";
import type {
  DecodedFrame,
  DeviceFileEntry,
  LibraryOptimizeMeta,
  ScreenMagic,
} from "@/types/screen";
import type { AppTheme } from "./FloatingHeader";

/** Crisp Apple-style range slider that renders reliably inside HTML Top-Layer dialogs. */
function ModalSlider({
  label,
  meta,
  min,
  max,
  step,
  value,
  color,
  onChange,
}: {
  label: string;
  meta: string;
  min: number;
  max: number;
  step: number;
  value: number;
  color: string;
  onChange: (value: number) => void;
}) {
  const pct = max > min ? Math.max(0, Math.min(100, ((value - min) / (max - min)) * 100)) : 0;
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2 text-[11px] leading-none">
        <span className="font-normal text-neutral-700 dark:text-neutral-200">{label}</span>
        <span className="font-mono text-neutral-500 tabular-nums dark:text-neutral-400">
          {meta}
        </span>
      </div>
      <div className="relative flex h-5 items-center">
        <div className="h-1.5 w-full overflow-hidden rounded-full bg-black/[0.12] dark:bg-white/[0.14]">
          <div
            className="h-full rounded-full"
            style={{ width: `${pct}%`, backgroundColor: color }}
          />
        </div>
        <div
          className="pointer-events-none absolute top-1/2 h-4 w-6 -translate-x-1/2 -translate-y-1/2 rounded-full border border-black/10 bg-white shadow-[0_1px_4px_rgba(0,0,0,0.22)] dark:border-white/15"
          style={{ left: `${pct}%` }}
        />
        <input
          type="range"
          min={min}
          max={max}
          step={step}
          value={value}
          aria-label={label}
          onChange={(e) => onChange(Number(e.target.value))}
          className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
        />
      </div>
    </div>
  );
}

function SyncCanvasPlayer({
  frames,
  playing,
  width,
  height,
}: {
  frames: DecodedFrame[];
  playing: boolean;
  width: number;
  height: number;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [idx, setIdx] = useState(0);

  const safeIdx = frames.length > 0 ? idx % frames.length : 0;

  useEffect(() => {
    const canvas = canvasRef.current;
    const frame = frames[safeIdx];
    if (!canvas || !frame) return;
    if (canvas.width !== frame.imageData.width || canvas.height !== frame.imageData.height) {
      canvas.width = frame.imageData.width;
      canvas.height = frame.imageData.height;
    }
    canvas.getContext("2d", { willReadFrequently: true })?.putImageData(frame.imageData, 0, 0);
  }, [frames, safeIdx]);

  useEffect(() => {
    if (!playing || frames.length <= 1) return;
    const delay = Math.max(25, frames[safeIdx]?.delay || 100);
    const t = window.setTimeout(() => {
      setIdx((prev) => (prev + 1) % frames.length);
    }, delay);
    return () => clearTimeout(t);
  }, [playing, frames, safeIdx]);

  // Fit inside 156x156 stage keeping pixel sharpness
  const scale = Math.min(148 / Math.max(1, width), 148 / Math.max(1, height));
  const dw = Math.round(width * scale);
  const dh = Math.round(height * scale);

  return (
    <div className="flex h-[160px] w-full items-center justify-center rounded-2xl bg-neutral-950 p-2 outline-1 -outline-offset-1 outline-black/10 dark:outline-white/10">
      <canvas
        ref={canvasRef}
        className="pixelated block rounded-[3px]"
        style={{ width: dw, height: dh }}
      />
    </div>
  );
}

export interface FlashOptimizerTarget {
  mode?: "replace" | "upload";
  sourceLabel?: string;
  sourceGroupId?: string;
  sourceGroupName?: string;
  file: DeviceFileEntry;
  width: number;
  height: number;
  magic: ScreenMagic;
  frames: DecodedFrame[];
}

interface FlashOptimizerModalProps {
  theme: AppTheme;
  target: FlashOptimizerTarget | null;
  measuredSpeedBps: number;
  isBusy: boolean;
  remainingFlashBytes: number | null;
  onClose: () => void;
  onSaveOptimizedOnly: (
    file: DeviceFileEntry,
    optimizedBinary: Uint8Array,
    optimizedFrames: DecodedFrame[],
    optimizeMeta?: LibraryOptimizeMeta,
  ) => Promise<void>;
  onConfirmReplace: (
    file: DeviceFileEntry,
    optimizedBinary: Uint8Array,
    optimizedFrames: DecodedFrame[],
    optimizeMeta?: LibraryOptimizeMeta,
  ) => Promise<void>;
}

function createDefaultOptions(total: number): FlashOptimizeOptions {
  // Align defaults 1:1 with the "balanced" (均衡) or "vfr" (丝滑 VFR for short anims) preset
  // so the active preset tab is visibly highlighted the moment the dialog opens!
  if (total <= 12) {
    return {
      similarityThreshold: 3.0,
      targetFps: 0,
      maxFrames: total,
      autoLoopTrim: true,
      trimStart: 0,
      trimEnd: Math.max(0, total - 1),
      speed: 1,
      dither: false,
    };
  }
  return {
    similarityThreshold: 2.5,
    targetFps: 12,
    maxFrames: Math.max(6, Math.round(total * 0.5)),
    autoLoopTrim: true,
    trimStart: 0,
    trimEnd: Math.max(0, total - 1),
    speed: 1,
    dither: false,
  };
}

interface FlashOptimizerBodyProps {
  theme: AppTheme;
  target: FlashOptimizerTarget;
  measuredSpeedBps: number;
  isBusy: boolean;
  remainingFlashBytes: number | null;
  onSaveOptimizedOnly: (
    file: DeviceFileEntry,
    optimizedBinary: Uint8Array,
    optimizedFrames: DecodedFrame[],
    optimizeMeta?: LibraryOptimizeMeta,
  ) => Promise<void>;
  onConfirmReplace: (
    file: DeviceFileEntry,
    optimizedBinary: Uint8Array,
    optimizedFrames: DecodedFrame[],
    optimizeMeta?: LibraryOptimizeMeta,
  ) => Promise<void>;
}

function FlashOptimizerBody({
  target,
  measuredSpeedBps,
  isBusy,
  remainingFlashBytes,
  onSaveOptimizedOnly,
  onConfirmReplace,
}: Omit<FlashOptimizerBodyProps, "theme">) {
  const frameCount = target.frames.length;
  const [playing, setPlaying] = useState(true);
  const [options, setOptions] = useState<FlashOptimizeOptions>(() =>
    createDefaultOptions(frameCount),
  );
  const [sessionReady, setSessionReady] = useState(false);
  const [result, setResult] = useState<FlashOptimizeResult | null>(null);
  const [loopHint, setLoopHint] = useState<string | null>(null);
  const [searchingLoop, setSearchingLoop] = useState(false);

  // Upload target frames ONCE to the background Rust Wasm Worker when modal opens
  useEffect(() => {
    if (target.frames.length === 0) return;
    const uploaded = optimizerWorker.uploadSession(
      "modal",
      target.frames.map((f) => f.imageData.data),
      target.frames.map((f) => f.delay || 100),
      target.width,
      target.height,
      target.magic,
      true,
    );
    if (uploaded) {
      queueMicrotask(() => setSessionReady(true));
    }
  }, [target]);

  const hasResultRef = useRef(false);

  // Run every slider/preset/budget adjustment completely off-main-thread in Rust Wasm Worker!
  useEffect(() => {
    if (target.frames.length === 0) return;
    if (!sessionReady && typeof Worker !== "undefined") return;
    let cancelled = false;
    const delayMs = hasResultRef.current ? 20 : 0;

    const timer = window.setTimeout(() => {
      if (typeof Worker === "undefined") {
        try {
          setResult(
            optimizeAmkFrames(
              target.frames,
              target.width,
              target.height,
              target.magic,
              target.file.size,
              options,
              measuredSpeedBps,
            ),
          );
        } catch {
          setResult(null);
        }
        return;
      }

      void optimizerWorker
        .optimize("modal", {
          trimStart: options.trimStart,
          trimEnd: options.trimEnd,
          speed: options.speed,
          targetFps: options.targetFps,
          deduplicateFrames: true,
          similarityThreshold: options.similarityThreshold,
          maxFrames: options.maxFrames,
          autoLoopTrim: options.autoLoopTrim ?? true,
          dither: options.dither,
        })
        .then((res) => {
          if (cancelled || !res) return;
          const binary = new Uint8Array(res.binary);
          const previewFrames: DecodedFrame[] = res.keptIndices.map((idx, k) => ({
            delay: res.delays[k],
            imageData: target.frames[idx]?.imageData ?? target.frames[0].imageData,
          }));
          const totalMs = res.delays.reduce((sum, d) => sum + d, 0);
          const durationSec = totalMs / 1000;
          const effectiveFps = durationSec > 0 ? res.keptIndices.length / durationSec : 0;
          const savedBytes = Math.max(0, target.file.size - binary.length);
          const savedPercent =
            target.file.size > 0
              ? Math.max(0, Math.round((1 - binary.length / target.file.size) * 100))
              : 0;

          hasResultRef.current = true;
          setResult({
            binary,
            frames: previewFrames,
            originalBytes: target.file.size,
            optimizedBytes: binary.length,
            savedBytes,
            savedPercent,
            originalFrameCount: target.frames.length,
            outputFrameCount: res.keptIndices.length,
            mergedSimilarCount: res.mergedSimilarCount,
            motionPrunedCount: res.motionPrunedCount,
            loopTrimmedCount: res.loopTrimmedCount,
            usedWasm: res.usedWasm,
            durationSec,
            effectiveFps,
            estimatedUploadSec: Math.max(0.5, binary.length / Math.max(1000, measuredSpeedBps)),
          });
        });
    }, delayMs);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [sessionReady, target, options, measuredSpeedBps]);

  const activePreset =
    options.similarityThreshold === 3.0 && options.targetFps === 0
      ? "vfr"
      : options.similarityThreshold === 1.0 && options.targetFps === 15
        ? "light"
        : options.similarityThreshold === 2.5 && options.targetFps === 12
          ? "balanced"
          : options.similarityThreshold === 5.0 && options.targetFps === 8
            ? "extreme"
            : null;

  const applyPreset = (preset: "vfr" | "light" | "balanced" | "extreme") => {
    const total = target.frames.length;
    setLoopHint(null);
    if (preset === "vfr") {
      // Dynamic Variable Frame Rate: keep native high FPS during motion bursts, merge slow holds
      setOptions((s) => ({
        ...s,
        similarityThreshold: 3.0,
        targetFps: 0,
        autoLoopTrim: true,
        maxFrames: Math.max(10, Math.min(total, Math.round(total * 0.55))),
      }));
    } else if (preset === "light") {
      setOptions((s) => ({
        ...s,
        similarityThreshold: 1.0,
        targetFps: 15,
        maxFrames: Math.max(8, Math.round(total * 0.75)),
      }));
    } else if (preset === "balanced") {
      setOptions((s) => ({
        ...s,
        similarityThreshold: 2.5,
        targetFps: 12,
        maxFrames: Math.max(6, Math.round(total * 0.5)),
      }));
    } else {
      setOptions((s) => ({
        ...s,
        similarityThreshold: 5.0,
        targetFps: 8,
        maxFrames: Math.max(4, Math.round(total * 0.3)),
      }));
    }
  };

  const handleFindGoldenLoop = async () => {
    if (frameCount < 8 || searchingLoop) return;
    setSearchingLoop(true);
    try {
      const minLen = Math.max(6, Math.min(10, Math.round(frameCount * 0.2)));
      const maxLen = Math.max(minLen + 2, Math.min(22, Math.round(frameCount * 0.5)));
      const found = await optimizerWorker.findGoldenLoop("modal", minLen, maxLen);
      if (found) {
        const len = found.end - found.start + 1;
        setOptions((s) => ({
          ...s,
          trimStart: found.start,
          trimEnd: found.end,
          targetFps: 0, // Keep full native high FPS inside the compact golden loop!
          similarityThreshold: 1.5,
          autoLoopTrim: false,
          maxFrames: len,
        }));
        setLoopHint(
          `黄金无缝循环 #${found.start + 1}–#${found.end + 1}（${len} 帧 · 首尾误差 ${found.seamDiff.toFixed(1)}%）`,
        );
      }
    } finally {
      setSearchingLoop(false);
    }
  };

  const isUploadMode = target.mode === "upload";
  const displayOriginalBytes = result?.originalBytes ?? target.file.size;
  const displayOriginalFrames = result?.originalFrameCount ?? frameCount;
  const displayOptimizedBytes = result?.optimizedBytes ?? target.file.size;
  const displayOutputFrames = result?.outputFrameCount ?? frameCount;
  const displayPreviewFrames = result?.frames ?? target.frames;
  const displaySavedPercent = result?.savedPercent ?? 0;
  const displaySavedBytes = result?.savedBytes ?? 0;
  const displayMergedSimilar = result?.mergedSimilarCount ?? 0;
  const displayMotionPruned = result?.motionPrunedCount ?? 0;
  const displayLoopTrimmed = result?.loopTrimmedCount ?? 0;
  const displayEffectiveFps = result?.effectiveFps ?? 0;
  const displayEtaSec =
    result?.estimatedUploadSec ?? Math.max(0.5, target.file.size / Math.max(1000, measuredSpeedBps));

  const projectedDelta = isUploadMode
    ? displayOptimizedBytes
    : displayOptimizedBytes - target.file.size;
  const flashOverflowBytes =
    result && remainingFlashBytes !== null && projectedDelta > remainingFlashBytes
      ? projectedDelta - Math.max(0, remainingFlashBytes)
      : 0;

  return (
    <>
      {/* Header */}
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <GlassDialogTitle className="flex min-w-0 items-center gap-2 text-sm font-medium text-neutral-900 dark:text-white">
            <Sparkles className="h-4 w-4 shrink-0 text-blue-600 dark:text-blue-400" />
            <span className="truncate">
              {isUploadMode
                ? `本地素材优化上传 · ${target.sourceLabel || target.file.name}`
                : `闪存动画智能瘦身 · ${target.file.name}`}
            </span>
          </GlassDialogTitle>
          <GlassDialogDescription className="mt-1 text-xs font-normal text-neutral-500 dark:text-neutral-400">
            {isUploadMode
              ? `实时对比优化前后效果，确认后直接写入键盘（目标文件 ${target.file.name}）。`
              : "实时对比压缩前后效果，确认后先删旧再原名写入键盘闪存。"}
            {displayLoopTrimmed > 0 && `（已无损裁掉重复循环 ${displayLoopTrimmed} 帧）`}
          </GlassDialogDescription>
        </div>

        <AppTooltip content={playing ? "暂停对比播放" : "继续对比播放"}>
          <button
            type="button"
            onClick={() => setPlaying((p) => !p)}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-black/10 bg-white text-neutral-700 transition-colors hover:bg-neutral-100 dark:border-white/12 dark:bg-neutral-800 dark:text-neutral-200"
          >
            {playing ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
          </button>
        </AppTooltip>
      </div>

      {/* Side-by-Side Live Before / After Comparison */}
      <div className="mt-4 grid grid-cols-[1fr_auto_1fr] items-center gap-3">
        {/* Original */}
        <div className="space-y-1.5">
          <div className="flex items-center justify-between text-[11px] tabular-nums">
            <span className="font-medium text-neutral-600 dark:text-neutral-300">
              原文件
            </span>
            <span className="font-mono text-neutral-500 dark:text-neutral-400">
              {formatBytes(displayOriginalBytes)} · {displayOriginalFrames}F
            </span>
          </div>
          <SyncCanvasPlayer
            frames={target.frames}
            playing={playing}
            width={target.width}
            height={target.height}
          />
        </div>

        {/* Savings Arrow */}
        <div className="flex flex-col items-center gap-1 px-1 text-center">
          <ArrowRight className="h-4 w-4 text-neutral-400" />
          {!result ? (
            <span className="font-mono text-[10px] text-neutral-400">计算中</span>
          ) : displaySavedPercent > 0 ? (
            <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 font-mono text-[11px] font-medium text-emerald-700 tabular-nums dark:text-emerald-300">
              -{displaySavedPercent}%
            </span>
          ) : (
            <span className="font-mono text-[10px] text-neutral-400">0%</span>
          )}
          {displaySavedBytes > 0 && (
            <span className="font-mono text-[10px] text-emerald-600 tabular-nums dark:text-emerald-400">
              省 {formatBytes(displaySavedBytes)}
            </span>
          )}
        </div>

        {/* Optimized */}
        <div className="space-y-1.5">
          <div className="flex items-center justify-between text-[11px] tabular-nums">
            <span className="font-medium text-blue-600 dark:text-blue-400">
              优化后实时预览
            </span>
            <span className="font-mono text-neutral-800 dark:text-neutral-100">
              {result
                ? `${formatBytes(displayOptimizedBytes)} · ${displayOutputFrames}F · ~${formatEta(displayEtaSec)}`
                : "正在计算优化预览..."}
            </span>
          </div>
          <SyncCanvasPlayer
            frames={displayPreviewFrames}
            playing={playing}
            width={target.width}
            height={target.height}
          />
        </div>
      </div>

      {/* Clean Structured 3-Row Algorithm Tuning Panel */}
      <div className="mt-4 divide-y divide-black/[0.06] rounded-2xl bg-[#eceef2] px-4 py-1 dark:divide-white/[0.07] dark:bg-[#1e2028]">
        {/* Row 1: Quick Presets, Golden Loop Finder & Target File Size */}
        <div className="space-y-2 py-3">
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <span className="text-[11px] font-medium text-neutral-600 dark:text-neutral-300">
              高帧率优化 / 目标体积
            </span>
            <div className="flex flex-wrap items-center gap-2">
              {frameCount >= 10 && (
                <AppTooltip content="自动搜索首尾衔接最平滑的短循环片段，保留原速高帧率同时大幅减小体积">
                  <button
                    type="button"
                    disabled={searchingLoop}
                    onClick={() => void handleFindGoldenLoop()}
                    className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full bg-emerald-600/92 px-3 text-[11px] font-medium text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.3),0_2px_6px_rgba(5,150,105,0.28)] transition-[background-color,transform] hover:bg-emerald-500 active:scale-[0.97] disabled:opacity-60"
                  >
                    <Repeat2 className="h-3.5 w-3.5" />
                    <span>{searchingLoop ? "搜索中..." : "找无缝短循环"}</span>
                  </button>
                </AppTooltip>
              )}
              <GlassTabs
                aria-label="优化档位"
                size="sm"
                value={activePreset}
                onValueChange={applyPreset}
                options={[
                  { value: "vfr", label: "丝滑 VFR" },
                  { value: "light", label: "轻度" },
                  { value: "balanced", label: "均衡" },
                  { value: "extreme", label: "极限" },
                ]}
              />
              <GlassTabs
                aria-label="目标体积上限"
                size="sm"
                value={
                  options.maxFrames === maxFramesForTargetKB(256, target.width, target.height)
                    ? "256"
                    : options.maxFrames === maxFramesForTargetKB(128, target.width, target.height)
                      ? "128"
                      : null
                }
                onValueChange={(v) => {
                  const kb = Number(v);
                  setOptions((s) => ({
                    ...s,
                    maxFrames: maxFramesForTargetKB(kb, target.width, target.height),
                  }));
                }}
                options={[
                  { value: "256", label: "≤256K" },
                  { value: "128", label: "≤128K" },
                ]}
              />
            </div>
          </div>
          {loopHint && (
            <div className="flex items-center justify-between rounded-xl bg-emerald-500/12 px-3 py-1.5 text-[11px] text-emerald-700 dark:bg-emerald-500/18 dark:text-emerald-300">
              <span>{loopHint}</span>
              <button
                type="button"
                onClick={() => {
                  setLoopHint(null);
                  setOptions((s) => ({
                    ...s,
                    trimStart: 0,
                    trimEnd: Math.max(0, frameCount - 1),
                    autoLoopTrim: true,
                    maxFrames: frameCount,
                  }));
                }}
                className="cursor-pointer text-[10px] underline underline-offset-2 opacity-80 hover:opacity-100"
              >
                恢复全段
              </button>
            </div>
          )}
        </div>

        {/* Row 2: Dual Crisp Sliders */}
        <div className="grid grid-cols-1 gap-x-6 gap-y-3 py-3.5 sm:grid-cols-2">
          <ModalSlider
            label="感知相似合并阈值"
            meta={`${options.similarityThreshold.toFixed(1)}% · 合并 ${displayMergedSimilar} 帧`}
            min={0}
            max={10}
            step={0.5}
            value={options.similarityThreshold}
            onChange={(v) =>
              setOptions((s) => ({ ...s, similarityThreshold: Number(v.toFixed(1)) }))
            }
            color="#10b981"
          />

          <ModalSlider
            label="运动关键帧上限"
            meta={`${options.maxFrames} 帧 · 精简 ${displayMotionPruned} 帧`}
            min={Math.min(2, frameCount)}
            max={Math.max(2, frameCount)}
            step={1}
            value={Math.min(frameCount, options.maxFrames)}
            onChange={(v) => setOptions((s) => ({ ...s, maxFrames: Math.round(v) }))}
            color="#2563eb"
          />
        </div>

        {/* Row 3: FPS Cap + Trim Range with clear spacing */}
        <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-3 py-3">
          <div className="flex flex-col gap-1.5">
            <span className="text-[11px] font-normal text-neutral-500 dark:text-neutral-400">
              帧率上限{result ? ` · ${displayEffectiveFps.toFixed(1)} FPS` : ""}
            </span>
            <GlassTabs
              aria-label="目标帧率"
              size="sm"
              value={String(options.targetFps)}
              onValueChange={(v) => setOptions((s) => ({ ...s, targetFps: Number(v) }))}
              options={[
                { value: "0", label: "原速" },
                { value: "15", label: "15" },
                { value: "12", label: "12" },
                { value: "10", label: "10" },
                { value: "8", label: "8" },
                { value: "6", label: "6" },
              ]}
            />
          </div>

          {frameCount > 2 && (
            <div className="flex items-end gap-2.5">
              <NumberField
                inPopover
                label="起始帧"
                min={1}
                max={Math.max(1, options.trimEnd)}
                value={options.trimStart + 1}
                onChange={(v) =>
                  setOptions((s) => ({ ...s, trimStart: Math.max(0, v - 1) }))
                }
                className="w-[104px]"
              />
              <NumberField
                inPopover
                label="结束帧"
                min={Math.min(frameCount, options.trimStart + 2)}
                max={frameCount}
                value={options.trimEnd + 1}
                onChange={(v) =>
                  setOptions((s) => ({ ...s, trimEnd: Math.min(frameCount - 1, v - 1) }))
                }
                className="w-[104px]"
              />
            </div>
          )}
        </div>
      </div>

      {/* Single-Row Footer Actions: Export on left, Cancel + Confirm side-by-side on right */}
      {flashOverflowBytes > 0 && (
        <div className="mt-3 rounded-xl border border-red-500/25 bg-red-500/10 px-3 py-2 text-[11px] text-red-700 dark:border-red-400/30 dark:text-red-300">
          预计超出键盘剩余闪存空间{" "}
          <span className="font-mono font-medium tabular-nums">
            {formatBytes(flashOverflowBytes)}
          </span>
          （当前剩余 {formatBytes(Math.max(0, remainingFlashBytes ?? 0))}），建议调低关键帧数或先清理闪存。
        </div>
      )}
      <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <AppTooltip content="先在本地保存优化后的 .CRS 文件备份">
            <button
              type="button"
              disabled={!result}
              onClick={() => {
                if (result) triggerDownload(result.binary, target.file.name);
              }}
              className="inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-full border border-black/10 bg-neutral-100 px-3.5 text-xs font-normal text-neutral-700 transition-colors hover:bg-neutral-200 disabled:opacity-50 dark:border-white/12 dark:bg-neutral-800 dark:text-neutral-200 dark:hover:bg-neutral-700"
            >
              <Download className="h-3.5 w-3.5" />
              <span>导出 .CRS</span>
            </button>
          </AppTooltip>

          <AppTooltip content="仅保存此优化版本到本地收藏库（自动归入原图分组并标记参数），不写入键盘">
            <GlassDialogClose
              variant="quiet"
              disabled={!result}
              onClick={() => {
                if (!result) return;
                const presetLabel = loopHint
                  ? "无缝短循环"
                  : activePreset === "vfr"
                    ? "丝滑 VFR"
                    : activePreset === "light"
                      ? "轻度"
                      : activePreset === "balanced"
                        ? "均衡"
                        : activePreset === "extreme"
                          ? "极限"
                          : "自定义优化";
                const meta: LibraryOptimizeMeta = {
                  presetLabel,
                  similarityThreshold: options.similarityThreshold,
                  targetFps: options.targetFps,
                  maxFrames: result.outputFrameCount,
                  trimStart: options.trimStart > 0 ? options.trimStart : undefined,
                  trimEnd: options.trimEnd < frameCount - 1 ? options.trimEnd : undefined,
                  savedPercent: result.savedPercent,
                };
                void onSaveOptimizedOnly(target.file, result.binary, result.frames, meta);
              }}
              className="!h-9 !w-auto !gap-1.5 !bg-emerald-600/12 !px-3.5 !text-xs !font-medium !text-emerald-700 hover:!bg-emerald-600/20 dark:!bg-emerald-500/20 dark:!text-emerald-300 dark:hover:!bg-emerald-500/30"
            >
              <BookmarkPlus className="h-3.5 w-3.5" />
              <span>仅存本地库</span>
            </GlassDialogClose>
          </AppTooltip>
        </div>

        <div className="flex items-center gap-2">
          <GlassDialogClose
            variant="quiet"
            className="!h-9 !w-auto !px-4 !text-xs !font-normal"
          >
            取消
          </GlassDialogClose>
          <GlassDialogClose
            variant="solid"
            disabled={!result}
            onClick={() => {
              if (!result) return;
              const presetLabel = loopHint
                ? "无缝短循环"
                : activePreset === "vfr"
                  ? "丝滑 VFR"
                  : activePreset === "light"
                    ? "轻度"
                    : activePreset === "balanced"
                      ? "均衡"
                      : activePreset === "extreme"
                        ? "极限"
                        : "自定义优化";
              const meta: LibraryOptimizeMeta = {
                presetLabel,
                similarityThreshold: options.similarityThreshold,
                targetFps: options.targetFps,
                maxFrames: result.outputFrameCount,
                trimStart: options.trimStart > 0 ? options.trimStart : undefined,
                trimEnd: options.trimEnd < frameCount - 1 ? options.trimEnd : undefined,
                savedPercent: result.savedPercent,
              };
              void onConfirmReplace(target.file, result.binary, result.frames, meta);
            }}
            className="!h-9 !w-auto !bg-blue-600 !px-5 !text-xs !font-medium !text-white hover:!bg-blue-500 disabled:opacity-60"
          >
            {!result
              ? "正在优化..."
              : isUploadMode
                ? isBusy
                  ? `加入写入队列 (${formatBytes(displayOptimizedBytes)})`
                  : `写入键盘 (${formatBytes(displayOptimizedBytes)})`
                : isBusy
                  ? `加入替换队列 (${formatBytes(displayOptimizedBytes)})`
                  : `替换写入键盘 (${formatBytes(displayOptimizedBytes)})`}
          </GlassDialogClose>
        </div>
      </div>
    </>
  );
}

export function FlashOptimizerModal({
  target,
  measuredSpeedBps,
  isBusy,
  remainingFlashBytes,
  onClose,
  onSaveOptimizedOnly,
  onConfirmReplace,
}: FlashOptimizerModalProps) {
  // Keep the last non-null target mounted while the dialog plays its smooth close animation
  const [renderedTarget, setRenderedTarget] = useState<FlashOptimizerTarget | null>(target);
  if (target !== null && target !== renderedTarget) {
    setRenderedTarget(target);
  }
  const activeTarget = target ?? renderedTarget;
  const targetKey = activeTarget
    ? `${activeTarget.mode ?? "replace"}_${activeTarget.file.name}_${activeTarget.file.size}_${activeTarget.frames.length}`
    : "";

  return (
    <GlassDialog
      open={target !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <GlassDialogContent
        tint={0.96}
        className="w-[min(45rem,calc(100vw-2rem))] p-5"
      >
        {activeTarget && (
          <FlashOptimizerBody
            key={targetKey}
            target={activeTarget}
            measuredSpeedBps={measuredSpeedBps}
            isBusy={isBusy}
            remainingFlashBytes={remainingFlashBytes}
            onSaveOptimizedOnly={onSaveOptimizedOnly}
            onConfirmReplace={onConfirmReplace}
          />
        )}
      </GlassDialogContent>
    </GlassDialog>
  );
}
