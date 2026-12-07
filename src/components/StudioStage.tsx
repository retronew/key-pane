import {
  Crop,
  FileUp,
  HardDrive,
  Magnet,
  Maximize2,
  Minimize2,
  MonitorPlay,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  SkipBack,
  SkipForward,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  GlassButton,
  GlassButtonGroup,
  GlassButtonGroupItem,
  GlassButtonGroupSeparator,
  GlassTabs,
} from "@/components/liquid-glass";
import { AppTooltip } from "@/components/ui/AppTooltip";
import { TimelineTrimBar } from "@/components/ui/TimelineTrimBar";
import type {
  DecodedFrame,
  EditSettings,
  EncodedAnimationStats,
  ScreenSpec,
} from "@/types/screen";
import type { AppTheme } from "./FloatingHeader";

type PreviewMode = "crop" | "hardware";
type StageMatMode = "auto" | "light" | "dark";
type HardwareZoomMode = "real" | "1" | "2" | "3";
type TransformMode =
  | "move"
  | "rotate"
  | "nw"
  | "ne"
  | "se"
  | "sw"
  | "n"
  | "e"
  | "s"
  | "w";

interface SnapGuides {
  vertical: number[]; // stage-center-relative X coords (e.g., -holeW/2, 0, +holeW/2)
  horizontal: number[]; // stage-center-relative Y coords (e.g., -holeH/2, 0, +holeH/2)
  angleSnapped: boolean;
}

interface ActiveTransform {
  mode: TransformMode;
  startClientX: number;
  startClientY: number;
  startCropX: number;
  startCropY: number;
  startSx: number;
  startSy: number;
  startRot: number;
  // Anchor point in stage-center-relative coordinates (for opposite corner/edge resize)
  anchorX: number;
  anchorY: number;
  // Stage center in viewport client coordinates (for rotation math)
  stageCenterX: number;
  stageCenterY: number;
  startPointerAngle: number;
}

interface StudioStageProps {
  theme: AppTheme;
  connected: boolean;
  sourceFrames: DecodedFrame[];
  previewFrames: DecodedFrame[];
  sourceName: string;
  sourceSize: { width: number; height: number } | null;
  screenSpec: ScreenSpec;
  settings: EditSettings;
  stats: EncodedAnimationStats | null;
  decodingPercent: number | null;
  isBusy: boolean;
  onUpdateSettings: (patch: Partial<EditSettings>) => void;
  onFitCover: () => void;
  onFitContain: () => void;
  onResetTransform: () => void;
  onOpenFilePicker: () => void;
  onOpenVault: () => void;
}

const PREVIEW_REF_W = 240;
const SNAP_THRESHOLD_PX = 6;
const SNAP_ANGLE_DEG = 4;
const MIN_BOX_PX = 16;

/** Samples border pixels of frame 0 to decide whether the image background is dark or light. */
function estimateImageBorderLuma(frame: DecodedFrame | undefined): number {
  if (!frame) return 0;
  const { data, width, height } = frame.imageData;
  if (width === 0 || height === 0) return 0;
  let sum = 0;
  let count = 0;
  const stepX = Math.max(1, Math.floor(width / 16));
  const stepY = Math.max(1, Math.floor(height / 16));

  const sample = (x: number, y: number) => {
    const i = (y * width + x) * 4;
    const a = data[i + 3] / 255;
    if (a < 0.15) return;
    sum += (data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114) * a;
    count++;
  };

  for (let x = 0; x < width; x += stepX) {
    sample(x, 0);
    sample(x, height - 1);
  }
  for (let y = 0; y < height; y += stepY) {
    sample(0, y);
    sample(width - 1, y);
  }
  return count > 0 ? sum / count : 0;
}

function normalizeDeg(deg: number): number {
  let d = ((deg + 180) % 360 + 360) % 360 - 180;
  if (d === -180) d = 180;
  return d;
}

/** Rotated CSS cursor for edge/corner handles so arrows match visual angle. */
function getRotatedCursor(baseAngleDeg: number, rotDeg: number): string {
  const a = (((baseAngleDeg + rotDeg) % 180) + 180) % 180;
  if (a < 22.5 || a >= 157.5) return "ew-resize";
  if (a < 67.5) return "nwse-resize";
  if (a < 112.5) return "ns-resize";
  return "nesw-resize";
}

export function StudioStage({
  theme,
  connected,
  sourceFrames,
  previewFrames,
  sourceName,
  sourceSize,
  screenSpec,
  settings,
  stats,
  decodingPercent,
  isBusy,
  onUpdateSettings,
  onFitCover,
  onFitContain,
  onResetTransform,
  onOpenFilePicker,
  onOpenVault,
}: StudioStageProps) {
  const [viewMode, setViewMode] = useState<PreviewMode>("crop");
  const [matMode, setMatMode] = useState<StageMatMode>("auto");
  const [hwZoom, setHwZoom] = useState<HardwareZoomMode>("real");
  const [dpr, setDpr] = useState(() =>
    typeof window !== "undefined" ? Math.max(1, window.devicePixelRatio || 1) : 1,
  );
  const [isPlaying, setIsPlaying] = useState(true);
  const [frameIndex, setFrameIndex] = useState(0);
  const [activeMode, setActiveMode] = useState<TransformMode | null>(null);
  const [snapGuides, setSnapGuides] = useState<SnapGuides>({
    vertical: [],
    horizontal: [],
    angleSnapped: false,
  });

  const stageRef = useRef<HTMLDivElement | null>(null);
  const cropCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const hwCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const transformRef = useRef<ActiveTransform | null>(null);
  const frameIndexRef = useRef(0);

  const hasMedia = sourceFrames.length > 0;
  const activeList =
    viewMode === "hardware" && previewFrames.length > 0 ? previewFrames : sourceFrames;

  const rangeStart =
    viewMode === "crop"
      ? Math.max(0, Math.min(Math.max(0, sourceFrames.length - 1), settings.trimStart))
      : 0;
  const rangeEnd =
    viewMode === "crop"
      ? Math.max(
          rangeStart,
          Math.min(
            Math.max(0, sourceFrames.length - 1),
            settings.trimEnd > 0 || (settings.trimEnd === 0 && settings.trimStart === 0 && sourceFrames.length <= 1)
              ? settings.trimEnd
              : settings.trimStart === 0 && settings.trimEnd === 0
                ? Math.max(0, sourceFrames.length - 1)
                : settings.trimEnd,
          ),
        )
      : Math.max(0, activeList.length - 1);

  const safeFrameIndex = Math.max(rangeStart, Math.min(rangeEnd, frameIndex));
  const canPlay = activeList.length > 1 && rangeEnd > rangeStart;

  const playbackRef = useRef({
    activeList,
    rangeStart,
    rangeEnd,
    viewMode,
    speed: settings.speed,
  });

  useEffect(() => {
    playbackRef.current = {
      activeList,
      rangeStart,
      rangeEnd,
      viewMode,
      speed: settings.speed,
    };
    frameIndexRef.current = safeFrameIndex;
  }, [activeList, rangeStart, rangeEnd, viewMode, settings.speed, safeFrameIndex]);

  const holeW = PREVIEW_REF_W;
  const holeH = Math.round((screenSpec.height / screenSpec.width) * PREVIEW_REF_W);

  const srcW = sourceSize?.width || sourceFrames[0]?.imageData.width || 128;
  const srcH = sourceSize?.height || sourceFrames[0]?.imageData.height || 128;

  const effectiveSx =
    settings.fitMode === "stretch" ? holeW / Math.max(1, srcW) : settings.cropScale;
  const effectiveSy =
    settings.fitMode === "stretch"
      ? holeH / Math.max(1, srcH)
      : (settings.cropScaleY ?? settings.cropScale);
  const effectiveRot = settings.fitMode === "stretch" ? 0 : settings.rotation || 0;
  const effectiveCropX = settings.fitMode === "stretch" ? 0 : settings.cropX;
  const effectiveCropY = settings.fitMode === "stretch" ? 0 : settings.cropY;

  const boxW = Math.max(MIN_BOX_PX, srcW * effectiveSx);
  const boxH = Math.max(MIN_BOX_PX, srcH * effectiveSy);

  // Auto-contrast mat: pick light checkerboard for dark images and dark checkerboard for bright images!
  const imageBorderLuma = useMemo(
    () => estimateImageBorderLuma(sourceFrames[0]),
    [sourceFrames],
  );
  const resolvedMat: "light" | "dark" =
    matMode === "auto"
      ? imageBorderLuma < 115
        ? "light"
        : "dark"
      : matMode;

  useEffect(() => {
    const syncDpr = () => setDpr(Math.max(1, window.devicePixelRatio || 1));
    window.addEventListener("resize", syncDpr);
    return () => window.removeEventListener("resize", syncDpr);
  }, []);

  // Continuous ref-driven playback loop: never stalls or resets when previewFrames/settings update
  useEffect(() => {
    if (!isPlaying || !canPlay) return;
    let cancelled = false;
    let timer = 0;

    const scheduleNext = () => {
      if (cancelled) return;
      const {
        activeList: list,
        rangeStart: start,
        rangeEnd: end,
        viewMode: mode,
        speed,
      } = playbackRef.current;

      if (list.length <= 1 || end <= start) return;

      const cur = Math.max(start, Math.min(end, frameIndexRef.current));
      const current = list[cur];
      const baseDelay = current?.delay || 100;
      const effectiveDelay =
        mode === "hardware"
          ? Math.max(20, baseDelay)
          : Math.max(20, Math.round(baseDelay / Math.max(0.1, speed)));

      timer = window.setTimeout(() => {
        if (cancelled) return;
        const latest = playbackRef.current;
        if (latest.activeList.length <= 1 || latest.rangeEnd <= latest.rangeStart) {
          scheduleNext();
          return;
        }
        const latestCur = Math.max(
          latest.rangeStart,
          Math.min(latest.rangeEnd, frameIndexRef.current),
        );
        const next =
          latestCur + 1 > latest.rangeEnd ? latest.rangeStart : latestCur + 1;
        frameIndexRef.current = next;
        setFrameIndex(next);
        scheduleNext();
      }, effectiveDelay);
    };

    scheduleNext();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [isPlaying, canPlay]);

  useEffect(() => {
    const frame = activeList[safeFrameIndex];
    if (!frame) return;
    const canvas = viewMode === "crop" ? cropCanvasRef.current : hwCanvasRef.current;
    if (!canvas) return;
    if (canvas.width !== frame.imageData.width || canvas.height !== frame.imageData.height) {
      canvas.width = frame.imageData.width;
      canvas.height = frame.imageData.height;
    }
    canvas.getContext("2d", { willReadFrequently: true })?.putImageData(frame.imageData, 0, 0);
  }, [activeList, safeFrameIndex, viewMode, hwZoom]);

  const startTransform = (mode: TransformMode, e: React.PointerEvent<HTMLElement>) => {
    if (!hasMedia || viewMode !== "crop" || e.button !== 0) return;
    const stageRect = stageRef.current?.getBoundingClientRect();
    if (!stageRect) return;

    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);

    const stageCenterX = stageRect.left + stageRect.width / 2;
    const stageCenterY = stageRect.top + stageRect.height / 2;

    const rad = (effectiveRot * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const hx = (srcW * effectiveSx) / 2;
    const hy = (srcH * effectiveSy) / 2;

    // Anchor = opposite corner or opposite edge center in stage-center-relative coordinates
    let localAnchorX = 0;
    let localAnchorY = 0;
    if (mode === "nw") {
      localAnchorX = hx;
      localAnchorY = hy;
    } else if (mode === "ne") {
      localAnchorX = -hx;
      localAnchorY = hy;
    } else if (mode === "se") {
      localAnchorX = -hx;
      localAnchorY = -hy;
    } else if (mode === "sw") {
      localAnchorX = hx;
      localAnchorY = -hy;
    } else if (mode === "e") {
      localAnchorX = -hx;
    } else if (mode === "w") {
      localAnchorX = hx;
    } else if (mode === "s") {
      localAnchorY = -hy;
    } else if (mode === "n") {
      localAnchorY = hy;
    }

    const anchorX = effectiveCropX + localAnchorX * cos - localAnchorY * sin;
    const anchorY = effectiveCropY + localAnchorX * sin + localAnchorY * cos;

    const startPointerAngle =
      (Math.atan2(
        e.clientY - (stageCenterY + effectiveCropY),
        e.clientX - (stageCenterX + effectiveCropX),
      ) *
        180) /
      Math.PI;

    transformRef.current = {
      mode,
      startClientX: e.clientX,
      startClientY: e.clientY,
      startCropX: effectiveCropX,
      startCropY: effectiveCropY,
      startSx: effectiveSx,
      startSy: effectiveSy,
      startRot: effectiveRot,
      anchorX,
      anchorY,
      stageCenterX,
      stageCenterY,
      startPointerAngle,
    };

    // If user starts interacting while in stretch mode, convert smoothly to free cover transform
    if (settings.fitMode === "stretch") {
      onUpdateSettings({
        fitMode: "cover",
        cropX: 0,
        cropY: 0,
        cropScale: Number(effectiveSx.toFixed(4)),
        cropScaleY: Number(effectiveSy.toFixed(4)),
        rotation: 0,
      });
    }

    setActiveMode(mode);
    setSnapGuides({ vertical: [], horizontal: [], angleSnapped: false });
  };

  const handleTransformMove = (e: React.PointerEvent<HTMLElement>) => {
    const tr = transformRef.current;
    if (!tr) return;
    e.stopPropagation();

    const bypassSnap = e.altKey;
    const halfHoleW = holeW / 2;
    const halfHoleH = holeH / 2;
    const vTargets = [-halfHoleW, 0, halfHoleW];
    const hTargets = [-halfHoleH, 0, halfHoleH];

    if (tr.mode === "move") {
      let nextX = tr.startCropX + (e.clientX - tr.startClientX);
      let nextY = tr.startCropY + (e.clientY - tr.startClientY);
      const vLines: number[] = [];
      const hLines: number[] = [];

      if (!bypassSnap) {
        const rad = (tr.startRot * Math.PI) / 180;
        const w = srcW * tr.startSx;
        const h = srcH * tr.startSy;
        // Axis-aligned bounding half-extents (works even when rotated!)
        const bbHalfW = (Math.abs(w * Math.cos(rad)) + Math.abs(h * Math.sin(rad))) / 2;
        const bbHalfH = (Math.abs(w * Math.sin(rad)) + Math.abs(h * Math.cos(rad))) / 2;

        // Snap center X, left edge, right edge against screen left/center/right
        const xCandidates = [
          { val: nextX, offset: 0 },
          { val: nextX - bbHalfW, offset: -bbHalfW },
          { val: nextX + bbHalfW, offset: bbHalfW },
        ];
        let bestDx = SNAP_THRESHOLD_PX + 1;
        let snappedX = nextX;
        let hitV: number | null = null;
        for (const c of xCandidates) {
          for (const target of vTargets) {
            const dist = Math.abs(c.val - target);
            if (dist < bestDx) {
              bestDx = dist;
              snappedX = target - c.offset;
              hitV = target;
            }
          }
        }
        if (hitV !== null && bestDx <= SNAP_THRESHOLD_PX) {
          nextX = snappedX;
          // Show all aligned vertical edges for clear feedback
          for (const target of vTargets) {
            if (
              Math.abs(nextX - target) < 0.6 ||
              Math.abs(nextX - bbHalfW - target) < 0.6 ||
              Math.abs(nextX + bbHalfW - target) < 0.6
            ) {
              vLines.push(target);
            }
          }
        }

        // Snap center Y, top edge, bottom edge against screen top/center/bottom
        const yCandidates = [
          { val: nextY, offset: 0 },
          { val: nextY - bbHalfH, offset: -bbHalfH },
          { val: nextY + bbHalfH, offset: bbHalfH },
        ];
        let bestDy = SNAP_THRESHOLD_PX + 1;
        let snappedY = nextY;
        let hitH: number | null = null;
        for (const c of yCandidates) {
          for (const target of hTargets) {
            const dist = Math.abs(c.val - target);
            if (dist < bestDy) {
              bestDy = dist;
              snappedY = target - c.offset;
              hitH = target;
            }
          }
        }
        if (hitH !== null && bestDy <= SNAP_THRESHOLD_PX) {
          nextY = snappedY;
          for (const target of hTargets) {
            if (
              Math.abs(nextY - target) < 0.6 ||
              Math.abs(nextY - bbHalfH - target) < 0.6 ||
              Math.abs(nextY + bbHalfH - target) < 0.6
            ) {
              hLines.push(target);
            }
          }
        }
      }

      setSnapGuides({ vertical: vLines, horizontal: hLines, angleSnapped: false });
      onUpdateSettings({
        cropX: Math.round(nextX * 10) / 10,
        cropY: Math.round(nextY * 10) / 10,
      });
      return;
    }

    if (tr.mode === "rotate") {
      const curAngle =
        (Math.atan2(
          e.clientY - (tr.stageCenterY + tr.startCropY),
          e.clientX - (tr.stageCenterX + tr.startCropX),
        ) *
          180) /
        Math.PI;
      let nextRot = normalizeDeg(tr.startRot + (curAngle - tr.startPointerAngle));
      let angleSnapped = false;

      if (!bypassSnap) {
        const snapAngles = [-180, -135, -90, -45, 0, 45, 90, 135, 180];
        for (const target of snapAngles) {
          if (Math.abs(nextRot - target) <= SNAP_ANGLE_DEG) {
            nextRot = target === -180 ? 180 : target;
            angleSnapped = true;
            break;
          }
        }
      }

      setSnapGuides({ vertical: [], horizontal: [], angleSnapped });
      onUpdateSettings({ rotation: Math.round(nextRot) });
      return;
    }

    // Resize via 4 corners or 4 edges
    const mouseX = e.clientX - tr.stageCenterX;
    const mouseY = e.clientY - tr.stageCenterY;
    const rad = (tr.startRot * Math.PI) / 180;
    const ux = Math.cos(rad);
    const uy = Math.sin(rad);
    const vx = -Math.sin(rad);
    const vy = Math.cos(rad);
    const isAxisAligned = Math.abs(tr.startRot % 90) < 0.1;
    const isZeroRot = Math.abs(tr.startRot) < 0.1;

    const dx = mouseX - tr.anchorX;
    const dy = mouseY - tr.anchorY;
    const localDx = dx * ux + dy * uy;
    const localDy = dx * vx + dy * vy;

    const vLines: number[] = [];
    const hLines: number[] = [];

    // Edge handles (independent axis resize with magnetic screen-edge snapping)
    if (tr.mode === "e" || tr.mode === "w") {
      const sign = tr.mode === "e" ? 1 : -1;
      let newW = Math.max(MIN_BOX_PX, localDx * sign);

      if (!bypassSnap && isZeroRot) {
        const movingEdgeX = tr.anchorX + sign * newW;
        for (const target of vTargets) {
          if (Math.abs(movingEdgeX - target) <= SNAP_THRESHOLD_PX) {
            const snappedW = (target - tr.anchorX) * sign;
            if (snappedW >= MIN_BOX_PX) {
              newW = snappedW;
              vLines.push(target);
              break;
            }
          }
        }
      }

      const nextSx = Math.max(0.05, Math.min(12, newW / srcW));
      const actualW = nextSx * srcW;
      const nextCx = tr.anchorX + sign * (actualW / 2) * ux;
      const nextCy = tr.anchorY + sign * (actualW / 2) * uy;

      setSnapGuides({ vertical: vLines, horizontal: hLines, angleSnapped: false });
      onUpdateSettings({
        cropX: Math.round(nextCx * 10) / 10,
        cropY: Math.round(nextCy * 10) / 10,
        cropScale: Number(nextSx.toFixed(4)),
        cropScaleY: Number(tr.startSy.toFixed(4)),
      });
      return;
    }

    if (tr.mode === "s" || tr.mode === "n") {
      const sign = tr.mode === "s" ? 1 : -1;
      let newH = Math.max(MIN_BOX_PX, localDy * sign);

      if (!bypassSnap && isZeroRot) {
        const movingEdgeY = tr.anchorY + sign * newH;
        for (const target of hTargets) {
          if (Math.abs(movingEdgeY - target) <= SNAP_THRESHOLD_PX) {
            const snappedH = (target - tr.anchorY) * sign;
            if (snappedH >= MIN_BOX_PX) {
              newH = snappedH;
              hLines.push(target);
              break;
            }
          }
        }
      }

      const nextSy = Math.max(0.05, Math.min(12, newH / srcH));
      const actualH = nextSy * srcH;
      const nextCx = tr.anchorX + sign * (actualH / 2) * vx;
      const nextCy = tr.anchorY + sign * (actualH / 2) * vy;

      setSnapGuides({ vertical: vLines, horizontal: hLines, angleSnapped: false });
      onUpdateSettings({
        cropX: Math.round(nextCx * 10) / 10,
        cropY: Math.round(nextCy * 10) / 10,
        cropScale: Number(tr.startSx.toFixed(4)),
        cropScaleY: Number(nextSy.toFixed(4)),
      });
      return;
    }

    // Corner handles (proportional scaling anchored at opposite corner, Shift = free aspect)
    const signX = tr.mode === "ne" || tr.mode === "se" ? 1 : -1;
    const signY = tr.mode === "se" || tr.mode === "sw" ? 1 : -1;
    const startW = srcW * tr.startSx;
    const startH = srcH * tr.startSy;

    let newW: number;
    let newH: number;

    if (e.shiftKey) {
      // Hold Shift for free independent corner sizing
      newW = Math.max(MIN_BOX_PX, localDx * signX);
      newH = Math.max(MIN_BOX_PX, localDy * signY);
    } else {
      // Proportional diagonal projection (zero jitter)
      const proj =
        (localDx * signX * startW + localDy * signY * startH) /
        Math.max(1, startW * startW + startH * startH);
      const minFactor = MIN_BOX_PX / Math.min(startW, startH);
      const factor = Math.max(minFactor, Math.min(12, proj));
      newW = startW * factor;
      newH = startH * factor;
    }

    // Magnetic edge snapping for axis-aligned corners
    if (!bypassSnap && isZeroRot && isAxisAligned) {
      const movingX = tr.anchorX + signX * newW;
      const movingY = tr.anchorY + signY * newH;
      let bestDist = SNAP_THRESHOLD_PX + 1;
      let snapAxis: "x" | "y" | null = null;
      let snapTarget = 0;

      for (const target of vTargets) {
        const d = Math.abs(movingX - target);
        if (d < bestDist) {
          bestDist = d;
          snapAxis = "x";
          snapTarget = target;
        }
      }
      for (const target of hTargets) {
        const d = Math.abs(movingY - target);
        if (d < bestDist) {
          bestDist = d;
          snapAxis = "y";
          snapTarget = target;
        }
      }

      if (snapAxis === "x" && bestDist <= SNAP_THRESHOLD_PX) {
        const snappedW = (snapTarget - tr.anchorX) * signX;
        if (snappedW >= MIN_BOX_PX) {
          const ratio = snappedW / newW;
          newW = snappedW;
          if (!e.shiftKey) newH = newH * ratio;
          vLines.push(snapTarget);
          // Check if Y also landed on a screen edge!
          const checkY = tr.anchorY + signY * newH;
          for (const ht of hTargets) {
            if (Math.abs(checkY - ht) < 1) hLines.push(ht);
          }
        }
      } else if (snapAxis === "y" && bestDist <= SNAP_THRESHOLD_PX) {
        const snappedH = (snapTarget - tr.anchorY) * signY;
        if (snappedH >= MIN_BOX_PX) {
          const ratio = snappedH / newH;
          newH = snappedH;
          if (!e.shiftKey) newW = newW * ratio;
          hLines.push(snapTarget);
          const checkX = tr.anchorX + signX * newW;
          for (const vt of vTargets) {
            if (Math.abs(checkX - vt) < 1) vLines.push(vt);
          }
        }
      }
    }

    const nextSx = Math.max(0.05, Math.min(12, newW / srcW));
    const nextSy = Math.max(0.05, Math.min(12, newH / srcH));
    const actualW = nextSx * srcW;
    const actualH = nextSy * srcH;

    const nextCx = tr.anchorX + signX * (actualW / 2) * ux + signY * (actualH / 2) * vx;
    const nextCy = tr.anchorY + signX * (actualW / 2) * uy + signY * (actualH / 2) * vy;

    setSnapGuides({ vertical: vLines, horizontal: hLines, angleSnapped: false });
    onUpdateSettings({
      cropX: Math.round(nextCx * 10) / 10,
      cropY: Math.round(nextCy * 10) / 10,
      cropScale: Number(nextSx.toFixed(4)),
      cropScaleY: Math.abs(nextSx - nextSy) < 0.0005 ? undefined : Number(nextSy.toFixed(4)),
    });
  };

  const endTransform = (e: React.PointerEvent<HTMLElement>) => {
    if (!transformRef.current) return;
    e.stopPropagation();
    transformRef.current = null;
    setActiveMode(null);
    setSnapGuides({ vertical: [], horizontal: [], angleSnapped: false });
  };

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (!hasMedia || viewMode !== "crop") return;
    e.preventDefault();
    const factor = e.deltaY > 0 ? 0.94 : 1.06;
    const nextSx = Math.max(0.05, Math.min(12, Number((effectiveSx * factor).toFixed(4))));
    const nextSy = Math.max(0.05, Math.min(12, Number((effectiveSy * factor).toFixed(4))));
    onUpdateSettings({
      fitMode: settings.fitMode === "stretch" ? "cover" : settings.fitMode,
      cropScale: nextSx,
      cropScaleY: Math.abs(nextSx - nextSy) < 0.0005 ? undefined : nextSy,
    });
  };

  const handleRotate90 = () => {
    const next = normalizeDeg(Math.round((effectiveRot + 90) / 90) * 90);
    onUpdateSettings({
      fitMode: settings.fitMode === "stretch" ? "cover" : settings.fitMode,
      cropScale: Number(effectiveSx.toFixed(4)),
      cropScaleY: Math.abs(effectiveSx - effectiveSy) < 0.0005 ? undefined : Number(effectiveSy.toFixed(4)),
      rotation: next,
    });
  };

  const filterCss = [
    settings.brightness !== 100 ? `brightness(${settings.brightness}%)` : "",
    settings.contrast !== 100 ? `contrast(${settings.contrast}%)` : "",
    settings.invert ? "invert(1)" : "",
  ]
    .filter(Boolean)
    .join(" ");

  const hwDisplayW =
    hwZoom === "real" ? screenSpec.width / dpr : screenSpec.width * Number(hwZoom);
  const hwDisplayH =
    hwZoom === "real" ? screenSpec.height / dpr : screenSpec.height * Number(hwZoom);
  const isSnapped =
    snapGuides.vertical.length > 0 ||
    snapGuides.horizontal.length > 0 ||
    snapGuides.angleSnapped;

  // High-contrast studio checkerboard pattern (always contrasts with the image!)
  const checkerboardStyle: React.CSSProperties =
    resolvedMat === "light"
      ? {
          backgroundColor: "#e6e9f0",
          backgroundImage:
            "linear-gradient(45deg, #d3d8e3 25%, transparent 25%), linear-gradient(-45deg, #d3d8e3 25%, transparent 25%), linear-gradient(45deg, transparent 75%, #d3d8e3 75%), linear-gradient(-45deg, transparent 75%, #d3d8e3 75%)",
          backgroundSize: "16px 16px",
          backgroundPosition: "0 0, 0 8px, 8px -8px, -8px 0px",
        }
      : {
          backgroundColor: "#1b1f29",
          backgroundImage:
            "linear-gradient(45deg, #252b38 25%, transparent 25%), linear-gradient(-45deg, #252b38 25%, transparent 25%), linear-gradient(45deg, transparent 75%, #252b38 75%), linear-gradient(-45deg, transparent 75%, #252b38 75%)",
          backgroundSize: "16px 16px",
          backgroundPosition: "0 0, 0 8px, 8px -8px, -8px 0px",
        };

  return (
    <section
      data-theme={theme}
      className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-[#f8f8fa] dark:bg-[#0c0d10]"
    >
      {!hasMedia ? (
        /* Seamless borderless Apple empty canvas */
        <div className="flex flex-1 flex-col items-center justify-center px-8 text-center">
          <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-black/[0.045] text-neutral-600 dark:bg-white/[0.07] dark:text-neutral-300">
            <FileUp className="h-5 w-5" strokeWidth={1.6} />
          </div>
          <h2 className="mt-4 text-base font-medium tracking-tight text-neutral-900 text-balance dark:text-white">
            拖入动画、图片或短视频，或 Ctrl+V 直接粘贴
          </h2>
          <p className="mt-1.5 text-xs text-neutral-500 dark:text-neutral-400">
            支持 GIF · MP4 / WebM · PNG / JPG · .CRS · .MXA / .MXAL
          </p>

          <div className="mt-6 flex items-center justify-center gap-2.5">
            <GlassButton
              material="tinted"
              size="md"
              disabled={isBusy}
              onClick={onOpenFilePicker}
              icon={<FileUp />}
              iconPosition="start"
              className="bg-blue-600 text-white"
            >
              选择文件
            </GlassButton>
            <GlassButton
              material="tinted"
              size="md"
              onClick={onOpenVault}
              icon={<HardDrive />}
              iconPosition="start"
              className="bg-white text-neutral-800 dark:bg-neutral-800 dark:text-neutral-100"
            >
              {connected ? "从键盘提取" : "打开素材库"}
            </GlassButton>
          </div>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          {/* Minimal 48px inline stage strip */}
          <div className="flex h-12 shrink-0 items-center justify-between gap-3 px-5">
            <div className="flex min-w-0 items-center gap-2">
              <AppTooltip content={sourceName} side="bottom">
                <span className="max-w-[220px] truncate text-xs font-medium text-neutral-800 dark:text-neutral-100">
                  {sourceName}
                </span>
              </AppTooltip>
              {sourceSize && (
                <span className="shrink-0 font-mono text-[11px] text-neutral-400 tabular-nums">
                  {sourceSize.width}×{sourceSize.height}
                </span>
              )}
            </div>

            <div className="flex shrink-0 items-center gap-2">
              <GlassTabs
                aria-label="预览模式"
                size="sm"
                value={viewMode}
                onValueChange={(nextMode) => {
                  setViewMode(nextMode);
                  const nextLen =
                    nextMode === "hardware" && previewFrames.length > 0
                      ? previewFrames.length
                      : sourceFrames.length;
                  const nextClamped =
                    nextLen > 0 ? Math.max(0, Math.min(nextLen - 1, safeFrameIndex)) : 0;
                  frameIndexRef.current = nextClamped;
                  setFrameIndex(nextClamped);
                }}
                options={[
                  { value: "crop", label: "编辑画布", icon: <Crop className="h-3 w-3" /> },
                  {
                    value: "hardware",
                    label: "实机像素",
                    icon: <MonitorPlay className="h-3 w-3" />,
                  },
                ]}
              />

              {viewMode === "crop" ? (
                <GlassButtonGroup
                  size="sm"
                  aria-label="视图变换"
                  className="bg-white text-neutral-800 dark:bg-neutral-800 dark:text-neutral-100"
                >
                  <AppTooltip content="等比填满屏幕 (Cover)" side="bottom">
                    <GlassButtonGroupItem aria-label="等比填满" onClick={onFitCover}>
                      <Maximize2 />
                    </GlassButtonGroupItem>
                  </AppTooltip>
                  <AppTooltip content="完整显示画面 (Contain)" side="bottom">
                    <GlassButtonGroupItem aria-label="完整适应" onClick={onFitContain}>
                      <Minimize2 />
                    </GlassButtonGroupItem>
                  </AppTooltip>
                  <AppTooltip content="顺时针旋转 90°" side="bottom">
                    <GlassButtonGroupItem aria-label="旋转90度" onClick={handleRotate90}>
                      <RotateCw />
                    </GlassButtonGroupItem>
                  </AppTooltip>
                  <GlassButtonGroupSeparator />
                  <AppTooltip content="重置位置、缩放与旋转" side="bottom">
                    <GlassButtonGroupItem aria-label="居中重置" onClick={onResetTransform}>
                      <RotateCcw />
                    </GlassButtonGroupItem>
                  </AppTooltip>
                </GlassButtonGroup>
              ) : (
                <GlassTabs
                  aria-label="像素显示比例"
                  size="sm"
                  value={hwZoom}
                  onValueChange={setHwZoom}
                  options={[
                    { value: "real", label: "真实 1:1" },
                    { value: "1", label: "1×" },
                    { value: "2", label: "2×" },
                    { value: "3", label: "3×" },
                  ]}
                />
              )}

              <GlassButton
                material="tinted"
                size="sm"
                disabled={isBusy}
                onClick={onOpenFilePicker}
                icon={<FileUp />}
                iconPosition="start"
                className="bg-white text-neutral-800 dark:bg-neutral-800 dark:text-neutral-100"
              >
                换图
              </GlassButton>
            </div>
          </div>

          {/* Open Center Stage */}
          <div className="flex min-h-0 flex-1 items-center justify-center px-6 py-3">
            {viewMode === "crop" ? (
              <div
                ref={stageRef}
                onPointerDown={(e) => startTransform("move", e)}
                onPointerMove={handleTransformMove}
                onPointerUp={endTransform}
                onPointerCancel={endTransform}
                onWheel={handleWheel}
                style={checkerboardStyle}
                className={`relative flex h-full w-full max-h-[460px] max-w-[600px] items-center justify-center overflow-hidden rounded-2xl select-none outline-1 -outline-offset-1 outline-black/12 dark:outline-white/12 ${
                  activeMode === "move" ? "cursor-grabbing" : "cursor-grab"
                }`}
              >
                {/* Hardware Screen Fill Backdrop ONLY inside the target screen viewport */}
                <div
                  className="pointer-events-none absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2"
                  style={{
                    width: `${holeW}px`,
                    height: `${holeH}px`,
                    backgroundColor: settings.bgColor,
                  }}
                />

                {/* Source Animated Image Canvas */}
                <canvas
                  ref={cropCanvasRef}
                  className={`pointer-events-none absolute top-1/2 left-1/2 max-w-none ${
                    settings.pixelated ? "pixelated" : ""
                  }`}
                  style={{
                    transform: `translate(calc(-50% + ${effectiveCropX}px), calc(-50% + ${effectiveCropY}px)) rotate(${effectiveRot}deg) scale(${effectiveSx}, ${effectiveSy})`,
                    filter: filterCss || undefined,
                  }}
                />

                {/* Soft Outer Crop Mask (translucent so overflow stays clearly observable!) */}
                <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
                  <div
                    className="relative"
                    style={{
                      width: `${holeW}px`,
                      height: `${holeH}px`,
                      boxShadow:
                        resolvedMat === "light"
                          ? "0 0 0 9999px rgba(100, 116, 139, 0.24)"
                          : "0 0 0 9999px rgba(8, 10, 16, 0.42)",
                    }}
                  >
                    {/* Crisp Dual-Tone Screen Viewport Frame (always visible on both light & dark art) */}
                    <div className="absolute inset-0 rounded-[2px] border border-white/95 shadow-[0_0_0_1px_rgba(15,23,42,0.45)]" />

                    {/* Subtle Rule-of-Thirds Grid while transforming */}
                    {activeMode && (
                      <>
                        <div className="absolute inset-x-0 top-1/3 border-t border-white/35" />
                        <div className="absolute inset-x-0 top-2/3 border-t border-white/35" />
                        <div className="absolute inset-y-0 left-1/3 border-l border-white/35" />
                        <div className="absolute inset-y-0 left-2/3 border-l border-white/35" />
                      </>
                    )}
                  </div>
                </div>

                {/* Live Magnetic Snap Alignment Guides (Figma-style crisp magenta laser lines) */}
                {snapGuides.vertical.map((xPos) => (
                  <div
                    key={`v-${xPos}`}
                    className="pointer-events-none absolute inset-y-0 z-20 w-[1.5px] -translate-x-1/2 bg-pink-500 shadow-[0_0_6px_rgba(236,72,153,0.75)]"
                    style={{ left: `calc(50% + ${xPos}px)` }}
                  />
                ))}
                {snapGuides.horizontal.map((yPos) => (
                  <div
                    key={`h-${yPos}`}
                    className="pointer-events-none absolute inset-x-0 z-20 h-[1.5px] -translate-y-1/2 bg-pink-500 shadow-[0_0_6px_rgba(236,72,153,0.75)]"
                    style={{ top: `calc(50% + ${yPos}px)` }}
                  />
                ))}

                {/* Interactive On-Image 8-Handle + Rotate Transform Box */}
                <div
                  className="pointer-events-none absolute top-1/2 left-1/2 z-30"
                  style={{
                    width: `${boxW}px`,
                    height: `${boxH}px`,
                    transform: `translate(calc(-50% + ${effectiveCropX}px), calc(-50% + ${effectiveCropY}px)) rotate(${effectiveRot}deg)`,
                  }}
                >
                  {/* Crisp Image Bounding Outline */}
                  <div
                    className={`absolute inset-0 border-[1.5px] transition-colors ${
                      isSnapped
                        ? "border-pink-500"
                        : activeMode
                          ? "border-blue-500"
                          : "border-blue-500/85"
                    }`}
                  />

                  {/* Top Rotation Stem + Handle */}
                  <div className="pointer-events-auto absolute -top-7 left-1/2 flex -translate-x-1/2 flex-col items-center">
                    <button
                      type="button"
                      aria-label="旋转画面"
                      onPointerDown={(e) => startTransform("rotate", e)}
                      onPointerMove={handleTransformMove}
                      onPointerUp={endTransform}
                      onPointerCancel={endTransform}
                      onDoubleClick={(e) => {
                        e.stopPropagation();
                        onUpdateSettings({ rotation: 0 });
                      }}
                      className={`flex h-5 w-5 cursor-grab items-center justify-center rounded-full border bg-white text-blue-600 shadow-md transition-transform hover:scale-110 active:cursor-grabbing ${
                        snapGuides.angleSnapped
                          ? "border-pink-500 text-pink-600 ring-2 ring-pink-500/30"
                          : "border-blue-600"
                      }`}
                    >
                      <RotateCw className="h-2.5 w-2.5" strokeWidth={2.2} />
                    </button>
                    <div className="h-2 w-[1.5px] bg-blue-500/90" />
                  </div>

                  {/* 4 Edge Handles (N, E, S, W) */}
                  {(
                    [
                      { id: "n" as const, pos: "top-0 left-1/2 -translate-x-1/2 -translate-y-1/2 h-4 w-8", bar: "h-[5px] w-5", baseAngle: 90 },
                      { id: "s" as const, pos: "bottom-0 left-1/2 -translate-x-1/2 translate-y-1/2 h-4 w-8", bar: "h-[5px] w-5", baseAngle: 90 },
                      { id: "w" as const, pos: "left-0 top-1/2 -translate-x-1/2 -translate-y-1/2 h-8 w-4", bar: "h-5 w-[5px]", baseAngle: 0 },
                      { id: "e" as const, pos: "right-0 top-1/2 translate-x-1/2 -translate-y-1/2 h-8 w-4", bar: "h-5 w-[5px]", baseAngle: 0 },
                    ]
                  ).map((edge) => (
                    <div
                      key={edge.id}
                      onPointerDown={(e) => startTransform(edge.id, e)}
                      onPointerMove={handleTransformMove}
                      onPointerUp={endTransform}
                      onPointerCancel={endTransform}
                      style={{ cursor: getRotatedCursor(edge.baseAngle, effectiveRot) }}
                      className={`pointer-events-auto absolute flex items-center justify-center ${edge.pos}`}
                    >
                      <span
                        className={`block rounded-full border border-blue-600 bg-white shadow-sm transition-transform hover:scale-115 ${edge.bar}`}
                      />
                    </div>
                  ))}

                  {/* 4 Corner Handles (NW, NE, SE, SW) */}
                  {(
                    [
                      { id: "nw" as const, pos: "top-0 left-0 -translate-x-1/2 -translate-y-1/2", baseAngle: 45 },
                      { id: "ne" as const, pos: "top-0 right-0 translate-x-1/2 -translate-y-1/2", baseAngle: 135 },
                      { id: "se" as const, pos: "bottom-0 right-0 translate-x-1/2 translate-y-1/2", baseAngle: 45 },
                      { id: "sw" as const, pos: "bottom-0 left-0 -translate-x-1/2 translate-y-1/2", baseAngle: 135 },
                    ]
                  ).map((corner) => (
                    <div
                      key={corner.id}
                      onPointerDown={(e) => startTransform(corner.id, e)}
                      onPointerMove={handleTransformMove}
                      onPointerUp={endTransform}
                      onPointerCancel={endTransform}
                      style={{ cursor: getRotatedCursor(corner.baseAngle, effectiveRot) }}
                      className={`pointer-events-auto absolute flex h-5 w-5 items-center justify-center ${corner.pos}`}
                    >
                      <span className="block h-2.5 w-2.5 rounded-[2.5px] border-[1.5px] border-blue-600 bg-white shadow-sm transition-transform hover:scale-125" />
                    </div>
                  ))}
                </div>

                {/* Top-Left Target Screen Viewport Pill (symmetrical to backdrop switcher, never overlaps rotation handle) */}
                <span className="pointer-events-none absolute top-2.5 left-2.5 z-40 rounded-full bg-black/55 px-2.5 py-0.5 font-mono text-[10px] font-normal text-white tabular-nums backdrop-blur-md">
                  屏幕视口 {screenSpec.width}×{screenSpec.height} · {screenSpec.magic}
                </span>

                {/* Top-Right Compact Stage Backdrop Switcher (Solves observing dark/light image edges) */}
                <div
                  onPointerDown={(e) => e.stopPropagation()}
                  className="absolute top-2.5 right-2.5 z-40 flex items-center gap-0.5 rounded-full bg-black/55 p-0.5 text-[10px] text-white backdrop-blur-md"
                >
                  {(
                    [
                      { id: "auto" as const, label: "自动对比", tip: "根据图片边缘明暗自动切换高对比背景" },
                      { id: "light" as const, label: "亮背景", tip: "浅色棋盘格背景（适合观察深色/黑底素材）" },
                      { id: "dark" as const, label: "暗背景", tip: "深色棋盘格背景（适合观察浅色/白底素材）" },
                    ]
                  ).map((opt) => (
                    <AppTooltip key={opt.id} content={opt.tip} side="bottom">
                      <button
                        type="button"
                        onClick={() => setMatMode(opt.id)}
                        className={`rounded-full px-2 py-0.5 font-normal transition-colors ${
                          matMode === opt.id
                            ? "bg-white text-neutral-900 shadow-sm"
                            : "text-white/80 hover:text-white"
                        }`}
                      >
                        {opt.label}
                      </button>
                    </AppTooltip>
                  ))}
                </div>

                {/* Bottom Live Transform & Snap HUD Pill */}
                <div className="pointer-events-none absolute bottom-2.5 left-1/2 z-40 flex -translate-x-1/2 items-center gap-2 rounded-full bg-neutral-900/78 px-3 py-1 font-mono text-[10.5px] font-normal text-white shadow-sm backdrop-blur-md tabular-nums">
                  {isSnapped && (
                    <span className="inline-flex items-center gap-0.5 text-pink-300">
                      <Magnet className="h-3 w-3" />
                      <span>已吸附</span>
                    </span>
                  )}
                  <span>
                    {Math.round(effectiveSx * 100)}%
                    {Math.abs(effectiveSx - effectiveSy) > 0.01 &&
                      `×${Math.round(effectiveSy * 100)}%`}
                  </span>
                  <span className="text-white/35">·</span>
                  <span>{Math.round(effectiveRot)}°</span>
                  {!activeMode && (
                    <>
                      <span className="text-white/35">·</span>
                      <span className="font-sans text-white/75">
                        拖拽四角/四边缩放 · 顶柄旋转 · Alt 微调
                      </span>
                    </>
                  )}
                </div>
              </div>
            ) : (
              <div className="flex flex-col items-center gap-3">
                <div
                  className={`bg-neutral-900 shadow-xl ring-1 ring-black/15 transition-all dark:bg-black dark:ring-white/15 ${
                    hwZoom === "real" ? "rounded-2xl p-2" : "rounded-3xl p-3"
                  }`}
                >
                  <div
                    className={`bg-black ring-1 ring-white/10 ${
                      hwZoom === "real" ? "rounded-lg p-1" : "rounded-xl p-1.5"
                    }`}
                  >
                    <canvas
                      ref={hwCanvasRef}
                      className="pixelated block max-h-[340px] max-w-full rounded-[2px]"
                      style={{
                        width: `${hwDisplayW}px`,
                        height: `${hwDisplayH}px`,
                      }}
                    />
                  </div>
                </div>
                <p className="font-mono text-[11px] text-neutral-500 tabular-nums dark:text-neutral-400">
                  {hwZoom === "real"
                    ? `RGB565 1:1 真实物理像素 · ${screenSpec.width}×${screenSpec.height} (DPR ${Number(dpr.toFixed(2))}×) · ${previewFrames.length} 帧`
                    : `RGB565 实机输出 (${hwZoom}× 放大观察) · ${screenSpec.width}×${screenSpec.height} · ${previewFrames.length} 帧`}
                </p>
              </div>
            )}
          </div>

          {/* Unified Timeline + Direct Trim Bar — exact 108px height aligned pixel-for-pixel with FloatingInspector footer */}
          <div className="flex h-[108px] shrink-0 flex-col justify-center gap-2 border-t border-black/[0.08] bg-[#eceef2] px-5 dark:border-white/[0.07] dark:bg-[#14151a]">
            {activeList.length > 1 ? (
              <TimelineTrimBar
                totalFrames={activeList.length}
                currentFrame={safeFrameIndex}
                trimStart={rangeStart}
                trimEnd={rangeEnd}
                canTrim={viewMode === "crop" && sourceFrames.length > 1}
                currentDelayMs={activeList[safeFrameIndex]?.delay ?? 100}
                durationLabel={stats ? `${stats.durationSec.toFixed(2)}s` : undefined}
                onSeek={(idx) => {
                  setIsPlaying(false);
                  frameIndexRef.current = idx;
                  setFrameIndex(idx);
                }}
                onChangeTrim={(nextStart, nextEnd) => {
                  onUpdateSettings({ trimStart: nextStart, trimEnd: nextEnd });
                }}
              />
            ) : (
              <div className="flex h-10 items-center justify-between text-[11px] text-neutral-500 dark:text-neutral-400">
                <span>单帧静态画面</span>
                <span className="font-mono tabular-nums">
                  {screenSpec.width}×{screenSpec.height} · RGB565
                </span>
              </div>
            )}

            <div className="flex items-center justify-between gap-3">
              <span className="w-28 font-mono text-[11px] text-neutral-500 tabular-nums dark:text-neutral-400">
                {activeList.length > 1
                  ? `${safeFrameIndex + 1} / ${activeList.length}`
                  : "1 / 1"}
              </span>

              <GlassButtonGroup
                size="sm"
                aria-label="播放控制"
                className="bg-white text-neutral-900 dark:bg-neutral-800 dark:text-neutral-100"
              >
                <AppTooltip content="上一帧" side="top">
                  <GlassButtonGroupItem
                    aria-label="上一帧"
                    disabled={activeList.length <= 1}
                    onClick={() => {
                      setIsPlaying(false);
                      const next = safeFrameIndex <= rangeStart ? rangeEnd : safeFrameIndex - 1;
                      frameIndexRef.current = next;
                      setFrameIndex(next);
                    }}
                  >
                    <SkipBack />
                  </GlassButtonGroupItem>
                </AppTooltip>
                <AppTooltip content={isPlaying ? "暂停播放" : "继续播放"} side="top">
                  <GlassButtonGroupItem
                    aria-label={isPlaying ? "暂停" : "播放"}
                    disabled={activeList.length <= 1}
                    onClick={() => setIsPlaying((p) => !p)}
                  >
                    {isPlaying ? <Pause /> : <Play />}
                  </GlassButtonGroupItem>
                </AppTooltip>
                <AppTooltip content="下一帧" side="top">
                  <GlassButtonGroupItem
                    aria-label="下一帧"
                    disabled={activeList.length <= 1}
                    onClick={() => {
                      setIsPlaying(false);
                      const next = safeFrameIndex >= rangeEnd ? rangeStart : safeFrameIndex + 1;
                      frameIndexRef.current = next;
                      setFrameIndex(next);
                    }}
                  >
                    <SkipForward />
                  </GlassButtonGroupItem>
                </AppTooltip>
              </GlassButtonGroup>

              <div className="flex w-28 items-center justify-end font-mono text-[11px] text-neutral-500 tabular-nums dark:text-neutral-400">
                {stats ? `${stats.effectiveFps.toFixed(1)} FPS` : ""}
              </div>
            </div>
          </div>
        </div>
      )}

      {decodingPercent !== null && (
        <div className="absolute inset-0 z-20 flex flex-col items-center justify-center bg-white/80 backdrop-blur-md dark:bg-black/75">
          <div className="h-7 w-7 animate-spin rounded-full border-2 border-blue-600 border-t-transparent" />
          <p className="mt-2.5 text-xs font-medium text-neutral-700 tabular-nums dark:text-neutral-200">
            正在解码... {decodingPercent}%
          </p>
        </div>
      )}
    </section>
  );
}
