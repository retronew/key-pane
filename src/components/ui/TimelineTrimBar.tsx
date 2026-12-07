import { RotateCcw } from "lucide-react";
import { useRef, useState } from "react";
import { AppTooltip } from "./AppTooltip";

interface TimelineTrimBarProps {
  totalFrames: number;
  currentFrame: number;
  trimStart: number;
  trimEnd: number;
  canTrim: boolean;
  currentDelayMs?: number;
  durationLabel?: string;
  onSeek: (frame: number) => void;
  onChangeTrim: (start: number, end: number) => void;
}

type DragTarget = "playhead" | "start" | "end" | null;

/**
 * Direct visual timeline scrubber with integrated In/Out trim brackets.
 * - Click or drag anywhere on the rail to scrub frames.
 * - Drag left/right blue trim handles directly on the rail to set start/end frames.
 * - Excluded regions outside [trimStart, trimEnd] are visually dimmed.
 */
export function TimelineTrimBar({
  totalFrames,
  currentFrame,
  trimStart,
  trimEnd,
  canTrim,
  currentDelayMs = 100,
  durationLabel,
  onSeek,
  onChangeTrim,
}: TimelineTrimBarProps) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const [dragging, setDragging] = useState<DragTarget>(null);

  const maxIdx = Math.max(1, totalFrames - 1);
  const safeStart = canTrim ? Math.max(0, Math.min(maxIdx, trimStart)) : 0;
  const safeEnd = canTrim ? Math.max(safeStart, Math.min(maxIdx, trimEnd)) : maxIdx;
  const safeCur = Math.max(0, Math.min(maxIdx, currentFrame));
  const isTrimmed = canTrim && (safeStart > 0 || safeEnd < maxIdx);
  const keptCount = safeEnd - safeStart + 1;

  const toPct = (idx: number) => (totalFrames <= 1 ? 0 : (idx / (totalFrames - 1)) * 100);
  const startPct = toPct(safeStart);
  const endPct = toPct(safeEnd);
  const curPct = toPct(safeCur);

  const clientXToFrame = (clientX: number): number => {
    const rect = trackRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || totalFrames <= 1) return 0;
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    return Math.round(ratio * (totalFrames - 1));
  };

  const applyDrag = (target: DragTarget, clientX: number) => {
    const idx = clientXToFrame(clientX);
    if (target === "start") {
      const nextStart = Math.max(0, Math.min(safeEnd, idx));
      onChangeTrim(nextStart, safeEnd);
      onSeek(nextStart);
    } else if (target === "end") {
      const nextEnd = Math.max(safeStart, Math.min(maxIdx, idx));
      onChangeTrim(safeStart, nextEnd);
      onSeek(nextEnd);
    } else if (target === "playhead") {
      const clamped = canTrim ? Math.max(safeStart, Math.min(safeEnd, idx)) : idx;
      onSeek(clamped);
    }
  };

  const beginDrag = (target: DragTarget, e: React.PointerEvent<HTMLElement>) => {
    if (e.button !== 0 || totalFrames <= 1) return;
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    setDragging(target);
    applyDrag(target, e.clientX);
  };

  const moveDrag = (e: React.PointerEvent<HTMLElement>) => {
    if (!dragging) return;
    e.stopPropagation();
    applyDrag(dragging, e.clientX);
  };

  const endDrag = (e: React.PointerEvent<HTMLElement>) => {
    if (!dragging) return;
    e.stopPropagation();
    setDragging(null);
  };

  return (
    <div className="flex h-12 flex-col justify-between select-none">
      {/* Fixed-height Metadata & Trim Status Row (strict h-5 so dragging never shifts layout!) */}
      <div className="flex h-5 shrink-0 items-center justify-between gap-2 text-[11px] leading-none">
        <div className="flex items-center gap-2 font-mono text-neutral-600 tabular-nums dark:text-neutral-300">
          <span>
            帧 {safeCur + 1}/{totalFrames}
          </span>
          <span className="text-neutral-400">·</span>
          <span className="text-neutral-500 dark:text-neutral-400">{currentDelayMs}ms</span>
          {durationLabel && (
            <>
              <span className="text-neutral-400">·</span>
              <span className="text-neutral-500 dark:text-neutral-400">{durationLabel}</span>
            </>
          )}
        </div>

        <div className="flex h-5 items-center gap-1.5">
          {isTrimmed ? (
            <>
              <span className="inline-flex h-4.5 items-center rounded-md bg-blue-600/12 px-1.5 font-mono text-[10px] font-medium text-blue-700 tabular-nums dark:bg-blue-500/20 dark:text-blue-300">
                保留 #{safeStart + 1}–#{safeEnd + 1} ({keptCount}帧)
              </span>
              <AppTooltip content="恢复全部帧范围" side="top">
                <button
                  type="button"
                  onClick={() => onChangeTrim(0, maxIdx)}
                  className="inline-flex h-4.5 items-center gap-0.5 rounded px-1 text-[10px] text-neutral-500 transition-colors hover:bg-black/[0.06] hover:text-neutral-900 dark:text-neutral-400 dark:hover:bg-white/[0.08] dark:hover:text-white"
                >
                  <RotateCcw className="h-2.5 w-2.5" />
                  <span>重置</span>
                </button>
              </AppTooltip>
            </>
          ) : canTrim ? (
            <span className="text-[10px] text-neutral-400 dark:text-neutral-500">
              拖动两侧蓝柄直接裁剪帧范围
            </span>
          ) : null}
        </div>
      </div>

      {/* Unified Scrub + In/Out Trim Track */}
      <div
        ref={trackRef}
        onPointerDown={(e) => beginDrag("playhead", e)}
        onPointerMove={moveDrag}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        className="relative flex h-6 w-full cursor-pointer items-center touch-none"
      >
        {/* Base Rail */}
        <div className="relative h-2.5 w-full overflow-hidden rounded-full bg-black/[0.11] dark:bg-white/[0.12]">
          {/* Dimmed Left Excluded Region */}
          {canTrim && startPct > 0 && (
            <div
              className="pointer-events-none absolute inset-y-0 left-0 bg-black/20 dark:bg-black/50"
              style={{ width: `${startPct}%` }}
            />
          )}

          {/* Dimmed Right Excluded Region */}
          {canTrim && endPct < 100 && (
            <div
              className="pointer-events-none absolute inset-y-0 right-0 bg-black/20 dark:bg-black/50"
              style={{ width: `${100 - endPct}%` }}
            />
          )}

          {/* Active Kept Window Fill */}
          <div
            className="pointer-events-none absolute inset-y-0 bg-blue-500/28 dark:bg-blue-400/28"
            style={{
              left: `${startPct}%`,
              width: `${Math.max(0, endPct - startPct)}%`,
            }}
          />

          {/* Progress Fill inside active window up to playhead */}
          <div
            className="pointer-events-none absolute inset-y-0 bg-blue-600/75 dark:bg-blue-500/80"
            style={{
              left: `${startPct}%`,
              width: `${Math.max(0, Math.min(endPct, curPct) - startPct)}%`,
            }}
          />
        </div>

        {/* Active Range Top/Bottom Crisp Frame Border */}
        {canTrim && (
          <div
            className="pointer-events-none absolute h-3.5 rounded-[4px] border-y-[1.5px] border-blue-600/85 dark:border-blue-400/85"
            style={{
              left: `${startPct}%`,
              width: `${Math.max(0, endPct - startPct)}%`,
            }}
          />
        )}

        {/* Left Trim Handle (In Point) */}
        {canTrim && (
          <div
            role="slider"
            tabIndex={0}
            aria-label="起始裁剪帧"
            aria-valuemin={1}
            aria-valuemax={safeEnd + 1}
            aria-valuenow={safeStart + 1}
            onPointerDown={(e) => beginDrag("start", e)}
            onPointerMove={moveDrag}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
            onKeyDown={(e) => {
              if (e.key === "ArrowLeft") onChangeTrim(Math.max(0, safeStart - 1), safeEnd);
              if (e.key === "ArrowRight") onChangeTrim(Math.min(safeEnd, safeStart + 1), safeEnd);
            }}
            style={{ left: `${startPct}%` }}
            className={`group absolute top-1/2 z-20 flex h-5 w-3 -translate-x-1/2 -translate-y-1/2 cursor-ew-resize items-center justify-center rounded-[4px] bg-blue-600 shadow-[0_1px_4px_rgba(0,0,0,0.3)] ring-1 ring-white/80 transition-transform hover:scale-110 dark:bg-blue-500 ${
              dragging === "start" ? "scale-115 ring-2 ring-white" : ""
            }`}
          >
            <span className="h-2.5 w-[1.5px] rounded-full bg-white/95" />
            {dragging === "start" && (
              <span className="pointer-events-none absolute -top-6 left-1/2 -translate-x-1/2 rounded bg-neutral-900 px-1.5 py-0.5 font-mono text-[10px] whitespace-nowrap text-white shadow">
                起 #{safeStart + 1}
              </span>
            )}
          </div>
        )}

        {/* Right Trim Handle (Out Point) */}
        {canTrim && (
          <div
            role="slider"
            tabIndex={0}
            aria-label="结束裁剪帧"
            aria-valuemin={safeStart + 1}
            aria-valuemax={totalFrames}
            aria-valuenow={safeEnd + 1}
            onPointerDown={(e) => beginDrag("end", e)}
            onPointerMove={moveDrag}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
            onKeyDown={(e) => {
              if (e.key === "ArrowLeft") onChangeTrim(safeStart, Math.max(safeStart, safeEnd - 1));
              if (e.key === "ArrowRight") onChangeTrim(safeStart, Math.min(maxIdx, safeEnd + 1));
            }}
            style={{ left: `${endPct}%` }}
            className={`group absolute top-1/2 z-20 flex h-5 w-3 -translate-x-1/2 -translate-y-1/2 cursor-ew-resize items-center justify-center rounded-[4px] bg-blue-600 shadow-[0_1px_4px_rgba(0,0,0,0.3)] ring-1 ring-white/80 transition-transform hover:scale-110 dark:bg-blue-500 ${
              dragging === "end" ? "scale-115 ring-2 ring-white" : ""
            }`}
          >
            <span className="h-2.5 w-[1.5px] rounded-full bg-white/95" />
            {dragging === "end" && (
              <span className="pointer-events-none absolute -top-6 left-1/2 -translate-x-1/2 rounded bg-neutral-900 px-1.5 py-0.5 font-mono text-[10px] whitespace-nowrap text-white shadow">
                止 #{safeEnd + 1}
              </span>
            )}
          </div>
        )}

        {/* Playhead Scrubber Thumb */}
        <div
          style={{ left: `${curPct}%` }}
          className={`pointer-events-none absolute top-1/2 z-10 h-4 w-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-blue-600 bg-white shadow-[0_1px_4px_rgba(0,0,0,0.28)] transition-transform dark:border-blue-400 ${
            dragging === "playhead" ? "scale-115" : ""
          }`}
        >
          {dragging === "playhead" && (
            <span className="pointer-events-none absolute -top-6 left-1/2 -translate-x-1/2 rounded bg-neutral-900 px-1.5 py-0.5 font-mono text-[10px] whitespace-nowrap text-white shadow">
              #{safeCur + 1}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}
