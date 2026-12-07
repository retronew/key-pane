import {
  Archive,
  BookmarkCheck,
  BookmarkPlus,
  Check,
  ChevronDown,
  Download,
  Eye,
  FileUp,
  Film,
  FolderOpen,
  HardDrive,
  Image as ImageIcon,
  Layers,
  LayoutGrid,
  Pause,
  Pencil,
  Play,
  PlugZap,
  RefreshCw,
  Search,
  ShieldAlert,
  Sparkles,
  Trash2,
  Upload,
  Zap,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  GlassButton,
  GlassTabs,
} from "@/components/liquid-glass";
import {
  GlassDialog,
  GlassDialogClose,
  GlassDialogContent,
  GlassDialogDescription,
  GlassDialogFooter,
  GlassDialogTitle,
} from "@/components/liquid-glass/glass-dialog";
import { GlassInput } from "@/components/liquid-glass/glass-input";
import {
  GlassPopover,
  GlassPopoverContent,
  GlassPopoverTrigger,
} from "@/components/liquid-glass/glass-popover";
import { AppTooltip } from "@/components/ui/AppTooltip";
import { NumberField } from "@/components/ui/NumberField";
import { parseAmkBinary } from "@/lib/amkCodec";
import { formatBytes } from "@/lib/format";
import { makeDevicePreviewKey } from "@/lib/libraryDb";
import type { DecodedFrame, DeviceFileEntry, LibraryItem } from "@/types/screen";

export interface DevicePreviewRecord {
  key: string;
  width: number;
  height: number;
  totalFrames: number;
  isFullAnim: boolean;
  thumbnail: string;
  frames: DecodedFrame[];
  rawBytes: Uint8Array;
  contentHash?: string;
}

const STORAGE_VAULT_AUTOPLAY = "keypane:vault-autoplay";
const STORAGE_VAULT_LIBRARY_VIEW = "keypane:vault-library-view";
const FLASH_CAPACITY_PRESETS_MB = [4, 8, 15, 16, 32] as const;
const TOOLBAR_INPUT_OPTICS = {
  shadow: 1,
  shadowSoftness: 1,
  shadowOffset: 1,
  shadowFlush: false,
} as const;
const parsedLibraryAmkCache = new Map<string, DecodedFrame[]>();

interface LibraryFolderGroup {
  key: string;
  title: string;
  original: LibraryItem | null;
  items: LibraryItem[];
  latestTimestamp: number;
}

function cleanLibraryGroupStem(name: string): string {
  return (
    name
      .replace(/\.[^.]+$/, "")
      .replace(/(?:_已调参|_优化|_均衡|_轻度|_极限|_丝滑\s*VFR|_无缝短循环|_自定义优化)+$/i, "")
      .trim() || "未命名素材"
  );
}

function loadLibraryViewPref(): "grouped" | "flat" {
  try {
    const raw = localStorage.getItem(STORAGE_VAULT_LIBRARY_VIEW);
    if (raw === "grouped" || raw === "flat") return raw;
  } catch {
    // Ignore storage errors
  }
  return "grouped";
}

function buildLibraryGroups(items: LibraryItem[]): LibraryFolderGroup[] {
  // First pass: collect explicit groupId -> canonical key, and map original item IDs / stems
  const idToGroupKey = new Map<string, string>();
  const stemToGroupKey = new Map<string, string>();

  // Assign stable group keys for originals first so variants attach cleanly to their source
  for (const item of items) {
    const stem = (item.groupName || cleanLibraryGroupStem(item.name)).toLowerCase();
    const isDerived = Boolean(item.isVariant || item.isPreset);
    if (!isDerived) {
      const key = item.groupId || item.id;
      idToGroupKey.set(item.id, key);
      if (item.groupId) idToGroupKey.set(item.groupId, key);
      if (!stemToGroupKey.has(stem)) stemToGroupKey.set(stem, key);
    }
  }

  const buckets = new Map<string, LibraryItem[]>();
  for (const item of items) {
    const stem = (item.groupName || cleanLibraryGroupStem(item.name)).toLowerCase();
    const key =
      (item.groupId && idToGroupKey.get(item.groupId)) ||
      idToGroupKey.get(item.id) ||
      stemToGroupKey.get(stem) ||
      item.groupId ||
      `stem:${stem}`;

    if (item.groupId && !idToGroupKey.has(item.groupId)) {
      idToGroupKey.set(item.groupId, key);
    }
    if (!stemToGroupKey.has(stem)) {
      stemToGroupKey.set(stem, key);
    }

    const list = buckets.get(key);
    if (list) list.push(item);
    else buckets.set(key, [item]);
  }

  const groups: LibraryFolderGroup[] = [];
  for (const [key, list] of buckets.entries()) {
    // Pick the original (non-variant & non-preset; if multiple, oldest source first)
    const originals = list
      .filter((i) => !i.isVariant && !i.isPreset)
      .sort((a, b) => a.timestamp - b.timestamp);
    const original = originals[0] ?? null;
    const rest = list
      .filter((i) => i !== original)
      .sort((a, b) => b.timestamp - a.timestamp);
    const ordered = original ? [original, ...rest] : rest;
    const latestTimestamp = ordered.reduce((m, i) => Math.max(m, i.timestamp), 0);
    const title =
      original?.groupName ||
      cleanLibraryGroupStem(original?.name || ordered[0]?.groupName || ordered[0]?.name || "素材组");

    groups.push({
      key,
      title,
      original,
      items: ordered,
      latestTimestamp,
    });
  }

  return groups.sort((a, b) => b.latestTimestamp - a.latestTimestamp);
}

function loadVaultAutoPlayPref(): boolean {
  try {
    const raw = localStorage.getItem(STORAGE_VAULT_AUTOPLAY);
    return raw === null ? true : raw !== "false";
  } catch {
    return true;
  }
}

function getCachedLibraryAmkFrames(item: LibraryItem): DecodedFrame[] {
  const cacheKey = `${item.id}_${item.size}`;
  const hit = parsedLibraryAmkCache.get(cacheKey);
  if (hit) return hit;
  try {
    const bytes =
      item.originalBuffer instanceof Uint8Array
        ? item.originalBuffer
        : new Uint8Array(item.originalBuffer);
    const parsed = parseAmkBinary(bytes).frames;
    if (parsedLibraryAmkCache.size >= 40) {
      const oldestKey = parsedLibraryAmkCache.keys().next().value;
      if (oldestKey) parsedLibraryAmkCache.delete(oldestKey);
    }
    parsedLibraryAmkCache.set(cacheKey, parsed);
    return parsed;
  } catch {
    return [];
  }
}

function AnimatedCardCanvas({
  frames,
  playing,
  className = "pixelated h-full w-full object-contain",
}: {
  frames: DecodedFrame[];
  playing: boolean;
  className?: string;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [inView, setInView] = useState(true);

  useEffect(() => {
    const el = canvasRef.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        setInView(Boolean(entries[0]?.isIntersecting));
      },
      { rootMargin: "120px" },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (frames.length === 0) return;
    const drawFrame = (frame: DecodedFrame | undefined) => {
      const canvas = canvasRef.current;
      if (!canvas || !frame) return;
      if (canvas.width !== frame.imageData.width || canvas.height !== frame.imageData.height) {
        canvas.width = frame.imageData.width;
        canvas.height = frame.imageData.height;
      }
      canvas.getContext("2d", { willReadFrequently: true })?.putImageData(frame.imageData, 0, 0);
    };

    if (!playing || !inView || frames.length <= 1) {
      drawFrame(frames[0]);
      return;
    }

    let idx = 0;
    let timer = 0;
    let disposed = false;

    const tick = () => {
      if (disposed) return;
      const frame = frames[idx];
      drawFrame(frame);
      const delay = Math.max(25, frame?.delay || 100);
      idx = (idx + 1) % frames.length;
      timer = window.setTimeout(tick, delay);
    };

    tick();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [frames, playing, inView]);

  return <canvas ref={canvasRef} className={className} />;
}

function LibraryCardPreview({ item, playing }: { item: LibraryItem; playing: boolean }) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const [inView, setInView] = useState(true);
  const [mediaUrl, setMediaUrl] = useState<string | null>(null);
  const [amkFrames, setAmkFrames] = useState<DecodedFrame[] | null>(null);

  const isSingleStatic = item.frameCount === 1;
  const isVideo = item.type.startsWith("video/");
  const isAnimatedImage =
    !isSingleStatic &&
    (item.type === "image/gif" || item.type === "image/webp" || /\.gif$/i.test(item.name));
  const isAmk =
    !isSingleStatic &&
    (item.type === "amk_bin" || /\.(crs|anim|bin)$/i.test(item.name));

  useEffect(() => {
    const el = wrapRef.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        setInView(Boolean(entries[0]?.isIntersecting));
      },
      { rootMargin: "120px" },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const activePlay = playing && inView;

  useEffect(() => {
    let disposed = false;
    if (!activePlay || (!isVideo && !isAnimatedImage)) {
      queueMicrotask(() => {
        if (!disposed) setMediaUrl(null);
      });
      return () => {
        disposed = true;
      };
    }
    const bytes =
      item.originalBuffer instanceof Uint8Array
        ? item.originalBuffer
        : new Uint8Array(item.originalBuffer);
    const safeBuf = bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    ) as ArrayBuffer;
    const blob = new Blob([safeBuf], {
      type: item.type || (isVideo ? "video/mp4" : "image/gif"),
    });
    const url = URL.createObjectURL(blob);
    queueMicrotask(() => {
      if (!disposed) setMediaUrl(url);
    });
    return () => {
      disposed = true;
      URL.revokeObjectURL(url);
    };
  }, [activePlay, isVideo, isAnimatedImage, item.originalBuffer, item.type]);

  useEffect(() => {
    let disposed = false;
    if (!activePlay || !isAmk) {
      queueMicrotask(() => {
        if (!disposed) setAmkFrames(null);
      });
      return () => {
        disposed = true;
      };
    }
    const frames = getCachedLibraryAmkFrames(item);
    queueMicrotask(() => {
      if (!disposed) setAmkFrames(frames.length > 1 ? frames : null);
    });
    return () => {
      disposed = true;
    };
  }, [activePlay, isAmk, item]);

  return (
    <div ref={wrapRef} className="h-full w-full">
      {activePlay && amkFrames && amkFrames.length > 1 ? (
        <AnimatedCardCanvas
          frames={amkFrames}
          playing
          className="pixelated h-full w-full object-cover"
        />
      ) : activePlay && isVideo && mediaUrl ? (
        <video
          src={mediaUrl}
          autoPlay
          loop
          muted
          playsInline
          className="h-full w-full object-cover"
        />
      ) : activePlay && isAnimatedImage && mediaUrl ? (
        <img
          src={mediaUrl}
          alt={item.name}
          className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-105"
        />
      ) : item.thumbnail ? (
        <img
          src={item.thumbnail}
          alt={item.name}
          className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-105"
        />
      ) : (
        <div className="flex h-full w-full items-center justify-center font-mono text-xs text-white/50">
          RAW
        </div>
      )}
    </div>
  );
}

interface FlashCapacityPopoverProps {
  deviceName: string;
  totalDeviceBytes: number;
  flashCapacityMb: number;
  queuedFlashDeltaBytes: number;
  onChangeFlashCapacityMb: (nextMb: number) => void;
}

/** Isolated popover component so opening/closing never re-renders the Vault gallery cards. */
function FlashCapacityPopover({
  deviceName,
  totalDeviceBytes,
  flashCapacityMb,
  queuedFlashDeltaBytes,
  onChangeFlashCapacityMb,
}: FlashCapacityPopoverProps) {
  const [open, setOpen] = useState(false);
  const [customCapMb, setCustomCapMb] = useState<number>(() =>
    flashCapacityMb > 0 ? flashCapacityMb : 15,
  );

  const flashCapacityBytes =
    flashCapacityMb > 0 ? Math.round(flashCapacityMb * 1024 * 1024) : null;
  const projectedDeviceBytes = Math.max(0, totalDeviceBytes + queuedFlashDeltaBytes);
  const usedRatio =
    flashCapacityBytes && flashCapacityBytes > 0
      ? Math.min(1, projectedDeviceBytes / flashCapacityBytes)
      : 0;
  const remainingBytes =
    flashCapacityBytes !== null ? flashCapacityBytes - projectedDeviceBytes : null;
  const isSpaceLow = remainingBytes !== null && usedRatio >= 0.85;
  const isSpaceFull = remainingBytes !== null && remainingBytes <= 0;

  return (
    <GlassPopover
      open={open}
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen);
        if (nextOpen) {
          queueMicrotask(() => {
            setCustomCapMb(flashCapacityMb > 0 ? flashCapacityMb : 15);
          });
        }
      }}
      from="top"
    >
      <GlassPopoverTrigger className="!h-8 !gap-2 !px-3 !font-mono !text-[11px] !font-normal tabular-nums">
        {flashCapacityBytes !== null ? (
          <>
            <span className="h-1.5 w-10 overflow-hidden rounded-full bg-black/12 dark:bg-white/18">
              <span
                className={`block h-full rounded-full transition-all ${
                  isSpaceFull
                    ? "bg-red-500"
                    : isSpaceLow
                      ? "bg-amber-500"
                      : "bg-blue-600 dark:bg-blue-400"
                }`}
                style={{ width: `${Math.round(usedRatio * 100)}%` }}
              />
            </span>
            <span
              className={
                isSpaceFull
                  ? "font-medium text-red-600 dark:text-red-400"
                  : isSpaceLow
                    ? "font-medium text-amber-700 dark:text-amber-300"
                    : "font-medium"
              }
            >
              {formatBytes(totalDeviceBytes)} / {flashCapacityMb} MB
            </span>
            <span className="text-[10px] opacity-65">
              {remainingBytes !== null && remainingBytes >= 0
                ? `剩 ${formatBytes(remainingBytes)}`
                : `超 ${formatBytes(Math.abs(remainingBytes ?? 0))}`}
            </span>
          </>
        ) : (
          <span>已用 {formatBytes(totalDeviceBytes)} · 不限</span>
        )}
        <ChevronDown
          className={`!size-3.5 opacity-60 transition-transform duration-150 ${open ? "rotate-180" : ""}`}
        />
      </GlassPopoverTrigger>

      <GlassPopoverContent
        data-glass-soft-lit=""
        over="edge"
        side="bottom"
        align="end"
        className="!w-[316px] !p-3.5"
      >
        <div className="flex items-center justify-between px-0.5">
          <span className="text-xs font-medium text-neutral-900 dark:text-white">
            键盘闪存容量上限
          </span>
          <span className="max-w-[130px] truncate font-mono text-[11px] font-normal text-neutral-500 dark:text-neutral-400">
            {deviceName || "当前设备"}
          </span>
        </div>

        {/* Subtle Glass-Native Live Usage Breakdown */}
        <div className="space-y-2 rounded-xl bg-black/[0.04] px-3 py-2.5 text-[11px] dark:bg-white/[0.07]">
          {flashCapacityBytes !== null && (
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-black/[0.09] dark:bg-white/[0.14]">
              <div
                className={`h-full rounded-full transition-all ${
                  isSpaceFull
                    ? "bg-red-500"
                    : isSpaceLow
                      ? "bg-amber-500"
                      : "bg-blue-600 dark:bg-blue-400"
                }`}
                style={{ width: `${Math.round(usedRatio * 100)}%` }}
              />
            </div>
          )}
          <div className="flex items-center justify-between font-mono tabular-nums">
            <span className="font-sans text-neutral-500 dark:text-neutral-400">当前已用</span>
            <span className="font-medium text-neutral-900 dark:text-white">
              {formatBytes(totalDeviceBytes)}
            </span>
          </div>
          {queuedFlashDeltaBytes !== 0 && (
            <div className="flex items-center justify-between font-mono tabular-nums">
              <span className="font-sans text-neutral-500 dark:text-neutral-400">队列预计变动</span>
              <span
                className={
                  queuedFlashDeltaBytes > 0
                    ? "text-blue-600 dark:text-blue-400"
                    : "text-emerald-600 dark:text-emerald-400"
                }
              >
                {queuedFlashDeltaBytes > 0 ? "+" : "-"}
                {formatBytes(Math.abs(queuedFlashDeltaBytes))}
              </span>
            </div>
          )}
          {remainingBytes !== null && (
            <div className="flex items-center justify-between border-t border-black/[0.06] pt-1.5 font-mono tabular-nums dark:border-white/[0.08]">
              <span className="font-sans text-neutral-500 dark:text-neutral-400">预计剩余</span>
              <span
                className={
                  remainingBytes < 0
                    ? "font-medium text-red-600 dark:text-red-400"
                    : remainingBytes < 1024 * 1024
                      ? "font-medium text-amber-600 dark:text-amber-400"
                      : "font-medium text-emerald-600 dark:text-emerald-400"
                }
              >
                {remainingBytes >= 0
                  ? formatBytes(remainingBytes)
                  : `超出 ${formatBytes(Math.abs(remainingBytes))}`}
              </span>
            </div>
          )}
        </div>

        {/* Subtle Glass-Native Preset Tiles */}
        <div className="grid grid-cols-3 gap-1.5">
          {FLASH_CAPACITY_PRESETS_MB.map((mb) => {
            const selected = flashCapacityMb === mb;
            return (
              <button
                key={mb}
                type="button"
                data-glass-pick=""
                onClick={() => {
                  setCustomCapMb(mb);
                  onChangeFlashCapacityMb(mb);
                  setOpen(false);
                }}
                className={`flex h-8 cursor-pointer items-center justify-between rounded-xl px-2.5 font-mono text-[11px] tabular-nums transition-colors ${
                  selected
                    ? "bg-blue-600/14 font-medium text-blue-700 ring-1 ring-blue-500/40 dark:bg-blue-500/24 dark:text-blue-300"
                    : "bg-black/[0.04] text-neutral-800 hover:bg-black/[0.08] dark:bg-white/[0.07] dark:text-neutral-100 dark:hover:bg-white/[0.13]"
                }`}
              >
                <span>{mb} MB</span>
                {selected && (
                  <Check className="h-3 w-3 shrink-0 text-blue-600 dark:text-blue-400" />
                )}
              </button>
            );
          })}
          <button
            type="button"
            data-glass-pick=""
            onClick={() => {
              onChangeFlashCapacityMb(0);
              setOpen(false);
            }}
            className={`flex h-8 cursor-pointer items-center justify-between rounded-xl px-2.5 text-[11px] transition-colors ${
              flashCapacityMb === 0
                ? "bg-blue-600/14 font-medium text-blue-700 ring-1 ring-blue-500/40 dark:bg-blue-500/24 dark:text-blue-300"
                : "bg-black/[0.04] text-neutral-800 hover:bg-black/[0.08] dark:bg-white/[0.07] dark:text-neutral-100 dark:hover:bg-white/[0.13]"
            }`}
          >
            <span>不限制</span>
            {flashCapacityMb === 0 && (
              <Check className="h-3 w-3 shrink-0 text-blue-600 dark:text-blue-400" />
            )}
          </button>
        </div>

        {/* Custom Capacity with Liquid Glass NumberField + Specular Apply Pill */}
        <div className="border-t border-black/[0.08] pt-3 dark:border-white/[0.1]">
          <div className="mb-2 flex items-center justify-between text-[11px] text-neutral-600 dark:text-neutral-300">
            <span>自定义容量（按设备 VID/PID 记住）</span>
          </div>
          <div className="flex items-center gap-1.5">
            <NumberField
              inPopover
              ariaLabel="自定义闪存容量"
              min={1}
              max={512}
              step={1}
              suffix="MB"
              value={customCapMb}
              onChange={setCustomCapMb}
              className="flex-1"
            />
            <button
              type="button"
              data-glass-pick=""
              onClick={() => {
                if (Number.isFinite(customCapMb) && customCapMb >= 1) {
                  onChangeFlashCapacityMb(customCapMb);
                  setOpen(false);
                }
              }}
              className="inline-flex h-8 shrink-0 cursor-pointer items-center justify-center rounded-full bg-blue-600/92 px-3.5 text-xs font-medium text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.35),0_2px_8px_rgba(37,99,235,0.35)] transition-[background-color,transform] duration-150 hover:bg-blue-500 active:scale-[0.97]"
            >
              应用
            </button>
          </div>
        </div>
      </GlassPopoverContent>
    </GlassPopover>
  );
}

interface VaultViewProps {
  connected: boolean;
  activeTab: "device" | "library";
  onChangeTab: (tab: "device" | "library") => void;
  deviceName: string;
  isBusy: boolean;
  deviceFiles: DeviceFileEntry[];
  flashCapacityMb: number;
  queuedFlashDeltaBytes: number;
  onChangeFlashCapacityMb: (nextMb: number) => void;
  devicePreviews: Record<string, DevicePreviewRecord>;
  loadingFiles: boolean;
  batchStatus: string | null;
  libraryItems: LibraryItem[];
  onConnect: () => Promise<void>;
  onRefreshDeviceFiles: () => Promise<void>;
  onScanAllDeviceCovers: () => Promise<void>;
  onLoadAllDeviceAnimations: () => Promise<void>;
  onSyncAllDeviceToLibrary: () => Promise<void>;
  onArchiveSingleDeviceFile: (file: DeviceFileEntry) => Promise<void>;
  onLoadSingleDeviceAnim: (file: DeviceFileEntry) => Promise<void>;
  onOpenDeviceFileInStudio: (file: DeviceFileEntry) => Promise<void>;
  onOptimizeDeviceFile: (file: DeviceFileEntry) => Promise<void>;
  onDownloadDeviceFileRaw: (file: DeviceFileEntry) => Promise<void>;
  onExportDeviceFileGif: (file: DeviceFileEntry) => Promise<void>;
  onDeleteDeviceFile: (file: DeviceFileEntry) => Promise<void>;
  onImportLocalFiles: (files: FileList | File[]) => Promise<void>;
  onSelectLibraryItem: (item: LibraryItem) => Promise<void>;
  onDirectUploadLibraryItem: (item: LibraryItem) => Promise<void>;
  onQuickUploadLibraryItem: (item: LibraryItem) => Promise<void>;
  onOptimizeUploadLibraryItem: (item: LibraryItem) => Promise<void>;
  onRenameLibraryItem: (id: string, newName: string) => Promise<void>;
  onDeleteLibraryItem: (id: string) => Promise<void>;
  onExportLibraryItem: (item: LibraryItem) => void;
  onExportAllLibrary: () => void;
}

export function VaultView({
  connected,
  activeTab: tab,
  onChangeTab: handleChangeTab,
  deviceName,
  isBusy,
  deviceFiles,
  flashCapacityMb,
  queuedFlashDeltaBytes,
  onChangeFlashCapacityMb,
  devicePreviews,
  loadingFiles,
  batchStatus,
  libraryItems,
  onConnect,
  onRefreshDeviceFiles,
  onScanAllDeviceCovers,
  onLoadAllDeviceAnimations,
  onSyncAllDeviceToLibrary,
  onArchiveSingleDeviceFile,
  onLoadSingleDeviceAnim,
  onOpenDeviceFileInStudio,
  onOptimizeDeviceFile,
  onDownloadDeviceFileRaw,
  onExportDeviceFileGif,
  onDeleteDeviceFile,
  onImportLocalFiles,
  onSelectLibraryItem,
  onDirectUploadLibraryItem,
  onQuickUploadLibraryItem,
  onOptimizeUploadLibraryItem,
  onRenameLibraryItem,
  onDeleteLibraryItem,
  onExportLibraryItem,
  onExportAllLibrary,
}: VaultViewProps) {
  const [libraryViewMode, setLibraryViewMode] = useState<"grouped" | "flat">(loadLibraryViewPref);
  const [openFolderKey, setOpenFolderKey] = useState<string | null>(null);
  const [renderedFolder, setRenderedFolder] = useState<LibraryFolderGroup | null>(null);
  const [search, setSearch] = useState("");
  const [autoPlayCards, setAutoPlayCards] = useState<boolean>(loadVaultAutoPlayPref);
  const [hoveredCardKey, setHoveredCardKey] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState("");
  const [pendingDeleteDevice, setPendingDeleteDevice] = useState<DeviceFileEntry | null>(null);
  const [pendingDeleteLocal, setPendingDeleteLocal] = useState<LibraryItem | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const handleChangeLibraryViewMode = (next: "grouped" | "flat") => {
    setLibraryViewMode(next);
    try {
      localStorage.setItem(STORAGE_VAULT_LIBRARY_VIEW, next);
    } catch {
      // Ignore storage errors
    }
  };

  const toggleAutoPlayCards = () => {
    setAutoPlayCards((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(STORAGE_VAULT_AUTOPLAY, String(next));
      } catch {
        // Ignore storage quota errors
      }
      return next;
    });
  };

  const totalDeviceBytes = useMemo(
    () => deviceFiles.reduce((sum, f) => sum + f.size, 0),
    [deviceFiles],
  );
  const animDeviceFiles = useMemo(
    () => deviceFiles.filter((f) => !f.isSystem),
    [deviceFiles],
  );
  const systemDeviceFiles = useMemo(
    () => deviceFiles.filter((f) => f.isSystem),
    [deviceFiles],
  );
  const libraryHashSet = useMemo(() => {
    const set = new Set<string>();
    for (const item of libraryItems) {
      if (item.contentHash) set.add(item.contentHash);
    }
    return set;
  }, [libraryItems]);
  const largestDeviceFile = useMemo(() => {
    if (animDeviceFiles.length === 0) return null;
    return animDeviceFiles.reduce((max, f) => (f.size > max.size ? f : max), animDeviceFiles[0]);
  }, [animDeviceFiles]);

  const filteredLibrary = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = q
      ? libraryItems.filter(
          (i) =>
            i.name.toLowerCase().includes(q) ||
            (i.groupName?.toLowerCase().includes(q) ?? false) ||
            (i.optimizeSummary?.toLowerCase().includes(q) ?? false),
        )
      : [...libraryItems];
    return list.sort((a, b) => b.timestamp - a.timestamp);
  }, [libraryItems, search]);

  const libraryGroups = useMemo(
    () => buildLibraryGroups(filteredLibrary),
    [filteredLibrary],
  );

  const activeFolder = useMemo(
    () => (openFolderKey ? libraryGroups.find((g) => g.key === openFolderKey) ?? null : null),
    [libraryGroups, openFolderKey],
  );
  if (activeFolder && activeFolder !== renderedFolder) {
    setRenderedFolder(activeFolder);
  }
  const displayFolder = activeFolder ?? renderedFolder;

  const commitRename = async (id: string) => {
    const trimmed = editingName.trim();
    setEditingId(null);
    if (trimmed) await onRenameLibraryItem(id, trimmed);
  };

  return (
    <section className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[#f8f8fa] dark:bg-[#0c0d10]">
      {/* Compact 52px inline bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-black/[0.06] bg-white px-5 py-2.5 dark:border-white/[0.07] dark:bg-[#111216]">
        <GlassTabs
          aria-label="资源分类"
          size="sm"
          value={tab}
          onValueChange={handleChangeTab}
          options={[
            {
              value: "device",
              label: connected ? `键盘闪存 · ${deviceFiles.length}` : "键盘闪存",
              icon: <HardDrive className="h-3 w-3" />,
            },
            {
              value: "library",
              label: `本地收藏库 · ${libraryItems.length}`,
              icon: <FolderOpen className="h-3 w-3" />,
            },
          ]}
        />

        {tab === "device" ? (
          <div className="flex flex-wrap items-center gap-2">
            {batchStatus && (
              <span className="text-xs font-normal text-blue-600 tabular-nums dark:text-blue-400">
                {batchStatus}
              </span>
            )}
            {connected && !batchStatus && (
              <FlashCapacityPopover
                deviceName={deviceName}
                totalDeviceBytes={totalDeviceBytes}
                flashCapacityMb={flashCapacityMb}
                queuedFlashDeltaBytes={queuedFlashDeltaBytes}
                onChangeFlashCapacityMb={onChangeFlashCapacityMb}
              />
            )}
            {connected && animDeviceFiles.length > 0 && (
              <>
                <AppTooltip
                  content={
                    autoPlayCards
                      ? "当前动图全部自动播放；点击暂停省电，暂停后鼠标悬停卡片可自动播放"
                      : "当前动图已暂停（悬停卡片自动播放）；点击开启全部自动播放"
                  }
                  side="bottom"
                >
                  <GlassButton
                    material="tinted"
                    size="sm"
                    onClick={toggleAutoPlayCards}
                    icon={autoPlayCards ? <Pause /> : <Play />}
                    iconPosition="start"
                    className={
                      autoPlayCards
                        ? "bg-neutral-100 text-neutral-800 dark:bg-neutral-800 dark:text-neutral-100"
                        : "bg-amber-500/15 text-amber-800 dark:bg-amber-400/20 dark:text-amber-200"
                    }
                  >
                    {autoPlayCards ? "暂停动图" : "悬停播放"}
                  </GlassButton>
                </AppTooltip>

                {largestDeviceFile && (
                  <AppTooltip
                    content={`智能分析并瘦身最大文件 ${largestDeviceFile.name}（${formatBytes(largestDeviceFile.size)}），忙碌时自动加入队列`}
                    side="bottom"
                  >
                    <GlassButton
                      material="tinted"
                      size="sm"
                      disabled={loadingFiles}
                      onClick={() => void onOptimizeDeviceFile(largestDeviceFile)}
                      icon={<Sparkles />}
                      iconPosition="start"
                      className="bg-emerald-600 text-white"
                    >
                      一键优化大文件
                    </GlassButton>
                  </AppTooltip>
                )}

                <AppTooltip content="仅读取每个文件的第 1 帧作为缩略图封面（支持排队）" side="bottom">
                  <GlassButton
                    material="tinted"
                    size="sm"
                    disabled={loadingFiles}
                    onClick={onScanAllDeviceCovers}
                    icon={<ImageIcon />}
                    iconPosition="start"
                    className="bg-neutral-100 text-neutral-800 dark:bg-neutral-800 dark:text-neutral-100"
                  >
                    极速扫封面
                  </GlassButton>
                </AppTooltip>

                <AppTooltip
                  content="将键盘闪存全部动画转存到本地收藏库，自动按 SHA-256 哈希去重（支持排队）"
                  side="bottom"
                >
                  <GlassButton
                    material="tinted"
                    size="sm"
                    disabled={loadingFiles}
                    onClick={onSyncAllDeviceToLibrary}
                    icon={<BookmarkPlus />}
                    iconPosition="start"
                    className="bg-neutral-100 text-neutral-800 dark:bg-neutral-800 dark:text-neutral-100"
                  >
                    转存本地库
                  </GlassButton>
                </AppTooltip>

                <AppTooltip content="读取全部闪存动画帧实时播放，同时自动去重转存本地库（支持排队）" side="bottom">
                  <GlassButton
                    material="tinted"
                    size="sm"
                    disabled={loadingFiles}
                    onClick={onLoadAllDeviceAnimations}
                    icon={<Play />}
                    iconPosition="start"
                    className="bg-blue-600 text-white"
                  >
                    加载全部动图
                  </GlassButton>
                </AppTooltip>
              </>
            )}
            {connected && (
              <AppTooltip content="刷新键盘闪存文件列表（支持排队）" side="bottom">
                <GlassButton
                  material="tinted"
                  size="sm"
                  disabled={loadingFiles}
                  onClick={onRefreshDeviceFiles}
                  icon={<RefreshCw className={loadingFiles ? "animate-spin" : ""} />}
                  aria-label="刷新闪存"
                  className="w-8 !px-0 bg-neutral-100 text-neutral-800 dark:bg-neutral-800 dark:text-neutral-100"
                />
              </AppTooltip>
            )}
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            {libraryItems.length > 0 && (
              <>
                <GlassTabs
                  aria-label="收藏库视图"
                  size="sm"
                  value={libraryViewMode}
                  onValueChange={handleChangeLibraryViewMode}
                  options={[
                    { value: "grouped", label: "分组", icon: <Layers className="h-3 w-3" /> },
                    { value: "flat", label: "平铺", icon: <LayoutGrid className="h-3 w-3" /> },
                  ]}
                />

                <AppTooltip
                  content={
                    autoPlayCards
                      ? "当前动图全部自动播放；点击暂停省电，暂停后鼠标悬停卡片可自动播放"
                      : "当前动图已暂停（悬停卡片自动播放）；点击开启全部自动播放"
                  }
                  side="bottom"
                >
                  <GlassButton
                    material="tinted"
                    size="sm"
                    onClick={toggleAutoPlayCards}
                    icon={autoPlayCards ? <Pause /> : <Play />}
                    iconPosition="start"
                    className={
                      autoPlayCards
                        ? "bg-neutral-100 text-neutral-800 dark:bg-neutral-800 dark:text-neutral-100"
                        : "bg-amber-500/15 text-amber-800 dark:bg-amber-400/20 dark:text-amber-200"
                    }
                  >
                    {autoPlayCards ? "暂停动图" : "悬停播放"}
                  </GlassButton>
                </AppTooltip>
              </>
            )}
            <GlassInput
              size="sm"
              value={search}
              onValueChange={setSearch}
              optics={TOOLBAR_INPUT_OPTICS}
              start={<Search />}
              clearLabel="清空"
              placeholder="搜索素材..."
              className="w-48"
            />
            <GlassButton
              material="tinted"
              size="sm"
              onClick={() => fileInputRef.current?.click()}
              icon={<FileUp />}
              iconPosition="start"
              className="bg-blue-600 text-white"
            >
              导入
            </GlassButton>
            {libraryItems.length > 0 && (
              <AppTooltip content="将全部本地收藏打包导出为兼容官方工坊的 .mxal 文件" side="bottom">
                <GlassButton
                  material="tinted"
                  size="sm"
                  onClick={onExportAllLibrary}
                  icon={<Archive />}
                  iconPosition="start"
                  className="bg-neutral-100 text-neutral-800 dark:bg-neutral-800 dark:text-neutral-100"
                >
                  导出全库
                </GlassButton>
              </AppTooltip>
            )}
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept="image/gif,image/png,image/jpeg,image/webp,image/bmp,video/mp4,video/webm,.crs,.anim,.bin,.mxa,.mxal"
              className="hidden"
              onChange={(e) => {
                if (e.target.files?.length) {
                  void onImportLocalFiles(e.target.files);
                  e.target.value = "";
                }
              }}
            />
          </div>
        )}
      </div>

      {/* Content */}
      <div className="apple-scroll flex-1 overflow-y-auto px-5 py-4">
        {tab === "device" ? (
          !connected ? (
            <div className="flex h-full flex-col items-center justify-center py-16 text-center">
              <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-black/[0.045] text-neutral-600 dark:bg-white/[0.07] dark:text-neutral-300">
                <HardDrive className="h-5 w-5" strokeWidth={1.6} />
              </div>
              <h3 className="mt-4 text-sm font-medium text-neutral-900 dark:text-white">
                尚未连接键盘
              </h3>
              <p className="mt-1 max-w-xs text-xs font-normal text-neutral-500 dark:text-neutral-400">
                连接键盘后可一键扫描封面、实时预览动图，并对过大文件进行算法瘦身与原名替换写入。
              </p>
              <div className="mt-5">
                <GlassButton
                  material="tinted"
                  size="md"
                  onClick={onConnect}
                  icon={<PlugZap />}
                  iconPosition="start"
                  className="bg-neutral-900 text-white dark:bg-white dark:text-neutral-950"
                >
                  连接键盘
                </GlassButton>
              </div>
            </div>
          ) : deviceFiles.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center py-16 text-xs font-normal text-neutral-500 dark:text-neutral-400">
              <p>{loadingFiles ? "正在扫描闪存..." : "键盘闪存中暂无文件"}</p>
            </div>
          ) : (
            <div className="space-y-5">
              {/* Compact high-density Flash Gallery Grid (~140px cards so 128x128 art looks crisp & refined) */}
              <div className="grid grid-cols-3 gap-3 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6 xl:grid-cols-8">
                {animDeviceFiles.map((file) => {
                  const key = makeDevicePreviewKey(file.name, file.size);
                  const preview = devicePreviews[key];
                  const hasLiveAnim = Boolean(preview?.isFullAnim && preview.frames.length > 0);
                  const hasCover = Boolean(preview?.thumbnail || preview?.frames.length);
                  const isHeavy = file.size >= 512 * 1024;
                  const isArchived = Boolean(
                    preview?.contentHash && libraryHashSet.has(preview.contentHash),
                  );

                  const cardHoverId = `dev:${key}`;
                  const shouldPlay = autoPlayCards || hoveredCardKey === cardHoverId;

                  return (
                    <div
                      key={`${file.index}-${file.name}`}
                      onMouseEnter={() => setHoveredCardKey(cardHoverId)}
                      onMouseLeave={() =>
                        setHoveredCardKey((cur) => (cur === cardHoverId ? null : cur))
                      }
                      onClick={() => {
                        void onOpenDeviceFileInStudio(file);
                      }}
                      className="group cursor-pointer"
                    >
                      <div className="relative flex aspect-square w-full items-center justify-center overflow-hidden rounded-xl bg-neutral-950 outline-1 -outline-offset-1 outline-black/10 dark:outline-white/10">
                        {hasLiveAnim ? (
                          <AnimatedCardCanvas frames={preview.frames} playing={shouldPlay} />
                        ) : hasCover && preview?.thumbnail ? (
                          <img
                            src={preview.thumbnail}
                            alt={file.name}
                            className="pixelated h-full w-full object-contain"
                          />
                        ) : (
                          <div className="flex flex-col items-center gap-1 px-2 text-center">
                            <span className="font-mono text-[11px] font-medium text-white/55">
                              {file.ext}
                            </span>
                            <span className="text-[10px] font-normal text-white/35">
                              未扫描
                            </span>
                          </div>
                        )}

                        {/* Compact corner badges */}
                        {preview && (
                          <span className="absolute top-1.5 left-1.5 rounded-full bg-black/65 px-1.5 py-0.5 font-mono text-[9px] font-normal text-white/95 backdrop-blur-md tabular-nums">
                            {hasLiveAnim ? `${preview.totalFrames}F` : `${preview.totalFrames}F 封面`}
                          </span>
                        )}

                        {isHeavy && (
                          <AppTooltip content="体积较大，建议点击优化瘦身" side="top">
                            <span className="absolute top-1.5 right-1.5 rounded-full bg-amber-500/85 px-1.5 py-0.5 text-[9px] font-medium text-white backdrop-blur-md">
                              偏大
                            </span>
                          </AppTooltip>
                        )}

                        {/* Hover Toolbar with uniform circular icons & wrap safety for narrow screens */}
                        <div
                          className="absolute inset-x-1.5 bottom-1.5 flex flex-wrap items-center justify-center gap-1 opacity-0 transition-opacity group-hover:opacity-100"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <AppTooltip content="智能优化瘦身 · 前后对比并替换写入（支持排队）" side="top">
                            <button
                              type="button"
                              aria-label="智能优化瘦身"
                              onClick={() => void onOptimizeDeviceFile(file)}
                              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-emerald-600/95 text-white backdrop-blur-md transition-transform hover:scale-105 hover:bg-emerald-500"
                            >
                              <Sparkles className="h-3 w-3" />
                            </button>
                          </AppTooltip>

                          {!hasLiveAnim && (
                            <AppTooltip content="加载完整帧播放动图（支持排队）" side="top">
                              <button
                                type="button"
                                aria-label="加载完整帧播放动图"
                                onClick={() => void onLoadSingleDeviceAnim(file)}
                                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-blue-600/95 text-white backdrop-blur-md transition-transform hover:scale-105 hover:bg-blue-500"
                              >
                                <Play className="h-2.5 w-2.5 fill-current" />
                              </button>
                            </AppTooltip>
                          )}

                          <AppTooltip content="载入创作台编辑（支持排队）" side="top">
                            <button
                              type="button"
                              aria-label="载入创作台编辑"
                              onClick={() => void onOpenDeviceFileInStudio(file)}
                              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-black/70 text-white backdrop-blur-md transition-transform hover:scale-105 hover:bg-black/90"
                            >
                              <Eye className="h-3 w-3" />
                            </button>
                          </AppTooltip>

                          <AppTooltip
                            content={
                              isArchived
                                ? "已转存本地收藏库（SHA-256 内容已存在，自动去重）"
                                : "转存到本地收藏库（自动按 SHA-256 哈希去重，支持排队）"
                            }
                            side="top"
                          >
                            <button
                              type="button"
                              aria-label="转存到本地收藏库"
                              onClick={() => void onArchiveSingleDeviceFile(file)}
                              className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-white backdrop-blur-md transition-transform hover:scale-105 ${
                                isArchived
                                  ? "bg-teal-600/95 hover:bg-teal-500"
                                  : "bg-black/70 hover:bg-black/90"
                              }`}
                            >
                              {isArchived ? (
                                <BookmarkCheck className="h-3 w-3" />
                              ) : (
                                <BookmarkPlus className="h-3 w-3" />
                              )}
                            </button>
                          </AppTooltip>

                          <AppTooltip content="转存标准 GIF（支持排队）" side="top">
                            <button
                              type="button"
                              aria-label="转存标准 GIF"
                              onClick={() => void onExportDeviceFileGif(file)}
                              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-black/70 text-white backdrop-blur-md transition-transform hover:scale-105 hover:bg-black/90"
                            >
                              <Film className="h-3 w-3" />
                            </button>
                          </AppTooltip>

                          <AppTooltip content="下载原始 .CRS（支持排队）" side="top">
                            <button
                              type="button"
                              aria-label="下载原始 CRS"
                              onClick={() => void onDownloadDeviceFileRaw(file)}
                              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-black/70 text-white backdrop-blur-md transition-transform hover:scale-105 hover:bg-black/90"
                            >
                              <Download className="h-3 w-3" />
                            </button>
                          </AppTooltip>

                          <AppTooltip content="从键盘删除（支持排队）" side="top">
                            <button
                              type="button"
                              aria-label="从键盘删除"
                              onClick={() => setPendingDeleteDevice(file)}
                              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-black/70 text-red-300 backdrop-blur-md transition-transform hover:scale-105 hover:bg-red-600 hover:text-white"
                            >
                              <Trash2 className="h-3 w-3" />
                            </button>
                          </AppTooltip>
                        </div>
                      </div>

                      <div className="mt-1.5 px-0.5">
                        <div className="flex items-center justify-between gap-1">
                          <AppTooltip content={`${file.name}（槽位 #${file.index}）`} side="bottom">
                            <span className="max-w-[96px] truncate font-mono text-[11px] font-medium text-neutral-900 dark:text-white">
                              {file.name}
                            </span>
                          </AppTooltip>
                          <span className="shrink-0 font-mono text-[10px] font-normal text-neutral-400 tabular-nums">
                            {formatBytes(file.size)}
                          </span>
                        </div>
                        <div className="text-[10px] font-normal text-neutral-400 tabular-nums">
                          {preview ? `${preview.width}×${preview.height}` : `#${file.index}`}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* Protected System Files */}
              {systemDeviceFiles.length > 0 && (
                <div className="border-t border-black/[0.06] pt-4 dark:border-white/[0.07]">
                  <div className="mb-2 text-[11px] font-medium text-neutral-400">
                    受保护的系统配置 ({systemDeviceFiles.length})
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {systemDeviceFiles.map((file) => (
                      <AppTooltip
                        key={`${file.index}-${file.name}`}
                        content="键盘辅助屏幕系统配置文件，禁止直接删除"
                        side="top"
                      >
                        <div className="inline-flex items-center gap-2 rounded-full bg-black/[0.04] px-3 py-1 text-xs font-normal text-neutral-600 dark:bg-white/[0.06] dark:text-neutral-300">
                          <ShieldAlert className="h-3.5 w-3.5 text-amber-500" />
                          <span className="font-mono">{file.name}</span>
                          <span className="font-mono text-[11px] text-neutral-400 tabular-nums">
                            {formatBytes(file.size)}
                          </span>
                        </div>
                      </AppTooltip>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )
        ) : filteredLibrary.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center py-16 text-center text-xs font-normal text-neutral-500 dark:text-neutral-400">
            <FolderOpen className="mb-2 h-6 w-6 opacity-45" />
            <p>{libraryItems.length === 0 ? "本地收藏库为空" : "未找到匹配素材"}</p>
            <p className="mt-1 text-[11px] opacity-75">
              拖入 GIF · MP4 / WebM · PNG / JPG · .CRS · .MXA 即可导入
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-3 gap-3 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6 xl:grid-cols-8">
            {libraryViewMode === "grouped"
              ? libraryGroups.map((group) => {
                  if (group.items.length === 1) {
                    const item = group.items[0];
                    const isOriginal = !item.isVariant && !item.isPreset;
                    const cardHoverId = `lib:${item.id}`;
                    const shouldPlay = autoPlayCards || hoveredCardKey === cardHoverId;

                    return (
                      <div
                        key={item.id}
                        onMouseEnter={() => setHoveredCardKey(cardHoverId)}
                        onMouseLeave={() =>
                          setHoveredCardKey((cur) => (cur === cardHoverId ? null : cur))
                        }
                        onClick={() => {
                          if (editingId !== item.id) void onSelectLibraryItem(item);
                        }}
                        className="group min-w-0 cursor-pointer"
                      >
                        <div className="relative aspect-square w-full overflow-hidden rounded-xl bg-neutral-950 outline-1 -outline-offset-1 outline-black/10 dark:outline-white/10">
                          <LibraryCardPreview item={item} playing={shouldPlay} />

                          {item.optimizeMeta?.presetLabel ? (
                            <AppTooltip
                              content={item.optimizeSummary || item.optimizeMeta.presetLabel}
                              side="top"
                            >
                              <span className="absolute top-1.5 left-1.5 rounded-full bg-emerald-600/85 px-1.5 py-0.5 text-[9px] font-medium text-white backdrop-blur-md">
                                {item.optimizeMeta.presetLabel}
                              </span>
                            </AppTooltip>
                          ) : item.isPreset ? (
                            <span className="absolute top-1.5 left-1.5 rounded-full bg-black/65 px-1.5 py-0.5 text-[9px] font-normal text-white backdrop-blur-md">
                              已调参
                            </span>
                          ) : isOriginal ? (
                            <span className="absolute top-1.5 left-1.5 rounded-full bg-blue-600/80 px-1.5 py-0.5 text-[9px] font-medium text-white backdrop-blur-md">
                              原图
                            </span>
                          ) : null}

                          {item.optimizeMeta?.savedPercent && item.optimizeMeta.savedPercent > 0 ? (
                            <span className="absolute top-1.5 right-1.5 rounded-full bg-black/65 px-1.5 py-0.5 font-mono text-[9px] font-medium text-emerald-300 backdrop-blur-md tabular-nums">
                              -{item.optimizeMeta.savedPercent}%
                            </span>
                          ) : null}

                          {/* Uniform circular hover actions matching Flash Gallery */}
                          <div
                            className="absolute inset-x-1.5 bottom-1.5 flex flex-wrap items-center justify-center gap-1 opacity-0 transition-opacity group-hover:opacity-100"
                            onClick={(e) => e.stopPropagation()}
                          >
                            <AppTooltip
                              content="直接原样上传键盘（不优化、原帧直传，支持排队）"
                              side="top"
                            >
                              <button
                                type="button"
                                aria-label="直接上传键盘"
                                onClick={() => void onDirectUploadLibraryItem(item)}
                                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-blue-600/95 text-white backdrop-blur-md transition-transform hover:scale-105 hover:bg-blue-500"
                              >
                                <Upload className="h-3 w-3" />
                              </button>
                            </AppTooltip>

                            <AppTooltip
                              content="一键均衡优化并上传键盘（自动归档分组，支持排队）"
                              side="top"
                            >
                              <button
                                type="button"
                                aria-label="一键优化上传键盘"
                                onClick={() => void onQuickUploadLibraryItem(item)}
                                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-indigo-600/95 text-white backdrop-blur-md transition-transform hover:scale-105 hover:bg-indigo-500"
                              >
                                <Zap className="h-3 w-3" />
                              </button>
                            </AppTooltip>

                            <AppTooltip
                              content="瘦身对比调参后上传键盘（免进编辑页，支持排队）"
                              side="top"
                            >
                              <button
                                type="button"
                                aria-label="瘦身预览后上传"
                                onClick={() => void onOptimizeUploadLibraryItem(item)}
                                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-emerald-600/95 text-white backdrop-blur-md transition-transform hover:scale-105 hover:bg-emerald-500"
                              >
                                <Sparkles className="h-3 w-3" />
                              </button>
                            </AppTooltip>

                            <AppTooltip content="重命名" side="top">
                              <button
                                type="button"
                                aria-label="重命名"
                                onClick={() => {
                                  setEditingId(item.id);
                                  setEditingName(item.name);
                                }}
                                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-black/70 text-white backdrop-blur-md transition-transform hover:scale-105 hover:bg-black/90"
                              >
                                <Pencil className="h-3 w-3" />
                              </button>
                            </AppTooltip>

                            <AppTooltip content="导出 .mxa" side="top">
                              <button
                                type="button"
                                aria-label="导出 MXA"
                                onClick={() => onExportLibraryItem(item)}
                                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-black/70 text-white backdrop-blur-md transition-transform hover:scale-105 hover:bg-black/90"
                              >
                                <Download className="h-3 w-3" />
                              </button>
                            </AppTooltip>

                            <AppTooltip content="删除" side="top">
                              <button
                                type="button"
                                aria-label="删除"
                                onClick={() => setPendingDeleteLocal(item)}
                                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-black/70 text-red-300 backdrop-blur-md transition-transform hover:scale-105 hover:bg-red-600 hover:text-white"
                              >
                                <Trash2 className="h-3 w-3" />
                              </button>
                            </AppTooltip>
                          </div>
                        </div>

                        <div className="mt-1.5 px-0.5">
                          {editingId === item.id ? (
                            <input
                              autoFocus
                              value={editingName}
                              onClick={(e) => e.stopPropagation()}
                              onChange={(e) => setEditingName(e.target.value)}
                              onBlur={() => void commitRename(item.id)}
                              onKeyDown={(e) => {
                                if (e.key === "Enter") void commitRename(item.id);
                                if (e.key === "Escape") setEditingId(null);
                              }}
                              className="w-full rounded-md border border-blue-500 bg-white px-1.5 py-0.5 text-xs font-normal text-neutral-900 outline-none dark:bg-neutral-950 dark:text-white"
                            />
                          ) : (
                            <AppTooltip content={item.name} side="bottom" className="w-full min-w-0">
                              <div className="w-full truncate text-[11px] font-medium text-neutral-900 dark:text-white">
                                {item.name}
                              </div>
                            </AppTooltip>
                          )}
                          {item.optimizeSummary && (
                            <AppTooltip
                              content={item.optimizeSummary}
                              side="bottom"
                              className="w-full min-w-0"
                            >
                              <div className="mt-0.5 w-full truncate font-mono text-[9.5px] text-emerald-600 dark:text-emerald-400">
                                {item.optimizeSummary}
                              </div>
                            </AppTooltip>
                          )}
                          <div className="mt-0.5 flex items-center justify-between text-[10px] font-normal text-neutral-400 tabular-nums">
                            <span>
                              {item.originalW}×{item.originalH}
                              {item.frameCount && item.frameCount > 1 ? ` · ${item.frameCount}F` : ""}
                            </span>
                            <span>{formatBytes(item.size)}</span>
                          </div>
                        </div>
                      </div>
                    );
                  }

                  // Distinctive Apple-style Frosted Card Folder with Folder Tab + Fanned Peeking Cards + 2x2 Mini-Grid
                  const previewItems = group.items.slice(0, 4);
                  const extraCount = Math.max(0, group.items.length - 4);
                  const variantCount = group.original
                    ? group.items.length - 1
                    : group.items.length;
                  const peekLeft = group.items[1] ?? group.items[0];
                  const peekRight = group.items[2] ?? group.items[0];

                  return (
                    <div
                      key={`folder:${group.key}`}
                      onClick={() => setOpenFolderKey(group.key)}
                      className="group min-w-0 cursor-pointer"
                    >
                      <div className="relative aspect-square w-full">
                        {/* Folder Backplate + Top-Left Folder Ear Tab */}
                        <div className="pointer-events-none absolute inset-x-0 top-2.5 bottom-0 rounded-xl border border-blue-500/25 bg-gradient-to-b from-blue-100/90 to-slate-200/80 shadow-xs dark:border-blue-400/25 dark:from-blue-950/75 dark:to-neutral-900/90" />
                        <div className="pointer-events-none absolute top-0 left-0 flex h-3.5 w-[46%] items-center gap-1 rounded-t-[9px] border border-b-0 border-blue-500/25 bg-blue-100/95 px-2 dark:border-blue-400/25 dark:bg-blue-950/85">
                          <span className="h-1.5 w-1.5 rounded-full bg-blue-500 dark:bg-blue-400" />
                          <span className="truncate font-mono text-[8.5px] font-medium text-blue-700 tabular-nums dark:text-blue-300">
                            {group.items.length} 项
                          </span>
                        </div>

                        {/* Fanned Real-Thumbnail Cards Peeking Out of the Folder Pocket */}
                        <div className="pointer-events-none absolute top-2 right-5 left-3 h-10 -rotate-5 overflow-hidden rounded-lg border border-black/10 bg-neutral-900 shadow-sm transition-transform duration-200 ease-out group-hover:-translate-y-1.5 group-hover:-rotate-8 dark:border-white/15">
                          {peekLeft?.thumbnail && (
                            <img
                              src={peekLeft.thumbnail}
                              alt=""
                              className="h-full w-full object-cover opacity-90"
                            />
                          )}
                        </div>
                        <div className="pointer-events-none absolute top-2 right-2.5 left-6 h-10 rotate-5 overflow-hidden rounded-lg border border-black/10 bg-neutral-900 shadow-sm transition-transform duration-200 ease-out group-hover:-translate-y-1.5 group-hover:rotate-8 dark:border-white/15">
                          {peekRight?.thumbnail && (
                            <img
                              src={peekRight.thumbnail}
                              alt=""
                              className="h-full w-full object-cover opacity-90"
                            />
                          )}
                        </div>

                        {/* Front Frosted Glass Folder Pocket with 2-up / 2x2 Thumbnail Grid */}
                        <div className="absolute inset-x-0 top-4 bottom-0 flex flex-col overflow-hidden rounded-xl border border-blue-500/30 bg-gradient-to-b from-white/94 via-slate-50/92 to-blue-50/88 p-1.5 shadow-[0_6px_16px_rgba(37,99,235,0.10),inset_0_1px_0_rgba(255,255,255,0.9)] backdrop-blur-md transition-all duration-200 group-hover:border-blue-500/50 group-hover:shadow-[0_8px_20px_rgba(37,99,235,0.16)] dark:border-blue-400/28 dark:from-neutral-800/94 dark:via-neutral-900/92 dark:to-blue-950/65 dark:shadow-[0_6px_16px_rgba(0,0,0,0.45),inset_0_1px_0_rgba(255,255,255,0.12)]">
                          <div
                            className={`grid min-h-0 flex-1 gap-1 ${
                              previewItems.length === 2 ? "grid-cols-2" : "grid-cols-2 grid-rows-2"
                            }`}
                          >
                            {previewItems.map((sub, idx) => {
                              const isOrigSlot = group.original?.id === sub.id;
                              const isLastWithExtra = idx === 3 && extraCount > 0;
                              return (
                                <div
                                  key={sub.id}
                                  className="relative overflow-hidden rounded-[6px] bg-neutral-950 ring-1 ring-black/10 dark:ring-white/12"
                                >
                                  {sub.thumbnail ? (
                                    <img
                                      src={sub.thumbnail}
                                      alt={sub.name}
                                      className="h-full w-full object-cover"
                                    />
                                  ) : (
                                    <div className="flex h-full w-full items-center justify-center font-mono text-[9px] text-white/45">
                                      RAW
                                    </div>
                                  )}
                                  {isOrigSlot && (
                                    <span className="absolute top-0.5 left-0.5 rounded bg-blue-600/92 px-1 py-px text-[8px] font-medium leading-tight text-white shadow-xs">
                                      原
                                    </span>
                                  )}
                                  {isLastWithExtra && (
                                    <div className="absolute inset-0 flex items-center justify-center bg-black/60 font-mono text-xs font-semibold text-white backdrop-blur-[2px]">
                                      +{extraCount + 1}
                                    </div>
                                  )}
                                </div>
                              );
                            })}
                          </div>

                          {/* Subtle Hover Hint Pill */}
                          <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-blue-950/15 opacity-0 backdrop-blur-[1px] transition-opacity duration-150 group-hover:opacity-100">
                            <span className="inline-flex items-center gap-1 rounded-full bg-blue-600/95 px-2.5 py-1 text-[10px] font-medium text-white shadow-md">
                              <Layers className="h-3 w-3" />
                              <span>展开 {group.items.length} 个版本</span>
                            </span>
                          </div>
                        </div>
                      </div>

                      <div className="mt-1.5 min-w-0 px-0.5">
                        <AppTooltip
                          content={`${group.title}（点击展开分组文件夹）`}
                          side="bottom"
                          className="w-full min-w-0"
                        >
                          <div className="flex w-full min-w-0 items-center gap-1">
                            <FolderOpen className="h-3 w-3 shrink-0 text-blue-600 dark:text-blue-400" />
                            <span className="min-w-0 flex-1 truncate text-[11px] font-medium text-neutral-900 dark:text-white">
                              {group.title}
                            </span>
                          </div>
                        </AppTooltip>
                        <div className="mt-0.5 flex items-center justify-between text-[10px] font-normal tabular-nums">
                          <span className="truncate text-blue-600/85 dark:text-blue-400/90">
                            {group.original ? `原图 + ${variantCount} 优化版` : `${group.items.length} 个版本`}
                          </span>
                        </div>
                      </div>
                    </div>
                  );
                })
              : filteredLibrary.map((item) => {
                  const isOriginal = !item.isVariant && !item.isPreset;
                  const cardHoverId = `lib:${item.id}`;
                  const shouldPlay = autoPlayCards || hoveredCardKey === cardHoverId;

                  return (
                    <div
                      key={item.id}
                      onMouseEnter={() => setHoveredCardKey(cardHoverId)}
                      onMouseLeave={() =>
                        setHoveredCardKey((cur) => (cur === cardHoverId ? null : cur))
                      }
                      onClick={() => {
                        if (editingId !== item.id) void onSelectLibraryItem(item);
                      }}
                      className="group cursor-pointer"
                    >
                      <div className="relative aspect-square w-full overflow-hidden rounded-xl bg-neutral-950 outline-1 -outline-offset-1 outline-black/10 dark:outline-white/10">
                        <LibraryCardPreview item={item} playing={shouldPlay} />

                        {item.optimizeMeta?.presetLabel ? (
                          <AppTooltip
                            content={item.optimizeSummary || item.optimizeMeta.presetLabel}
                            side="top"
                          >
                            <span className="absolute top-1.5 left-1.5 rounded-full bg-emerald-600/85 px-1.5 py-0.5 text-[9px] font-medium text-white backdrop-blur-md">
                              {item.optimizeMeta.presetLabel}
                            </span>
                          </AppTooltip>
                        ) : item.isPreset ? (
                          <span className="absolute top-1.5 left-1.5 rounded-full bg-black/65 px-1.5 py-0.5 text-[9px] font-normal text-white backdrop-blur-md">
                            已调参
                          </span>
                        ) : isOriginal ? (
                          <span className="absolute top-1.5 left-1.5 rounded-full bg-blue-600/80 px-1.5 py-0.5 text-[9px] font-medium text-white backdrop-blur-md">
                            原图
                          </span>
                        ) : null}

                        {item.optimizeMeta?.savedPercent && item.optimizeMeta.savedPercent > 0 ? (
                          <span className="absolute top-1.5 right-1.5 rounded-full bg-black/65 px-1.5 py-0.5 font-mono text-[9px] font-medium text-emerald-300 backdrop-blur-md tabular-nums">
                            -{item.optimizeMeta.savedPercent}%
                          </span>
                        ) : null}

                        {/* Uniform circular hover actions matching Flash Gallery */}
                        <div
                          className="absolute inset-x-1.5 bottom-1.5 flex flex-wrap items-center justify-center gap-1 opacity-0 transition-opacity group-hover:opacity-100"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <AppTooltip
                            content="直接原样上传键盘（不优化、原帧直传，支持排队）"
                            side="top"
                          >
                            <button
                              type="button"
                              aria-label="直接上传键盘"
                              onClick={() => void onDirectUploadLibraryItem(item)}
                              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-blue-600/95 text-white backdrop-blur-md transition-transform hover:scale-105 hover:bg-blue-500"
                            >
                              <Upload className="h-3 w-3" />
                            </button>
                          </AppTooltip>

                          <AppTooltip
                            content="一键均衡优化并上传键盘（自动归档分组，支持排队）"
                            side="top"
                          >
                            <button
                              type="button"
                              aria-label="一键优化上传键盘"
                              onClick={() => void onQuickUploadLibraryItem(item)}
                              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-indigo-600/95 text-white backdrop-blur-md transition-transform hover:scale-105 hover:bg-indigo-500"
                            >
                              <Zap className="h-3 w-3" />
                            </button>
                          </AppTooltip>

                          <AppTooltip
                            content="瘦身对比调参后上传键盘（免进编辑页，支持排队）"
                            side="top"
                          >
                            <button
                              type="button"
                              aria-label="瘦身预览后上传"
                              onClick={() => void onOptimizeUploadLibraryItem(item)}
                              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-emerald-600/95 text-white backdrop-blur-md transition-transform hover:scale-105 hover:bg-emerald-500"
                            >
                              <Sparkles className="h-3 w-3" />
                            </button>
                          </AppTooltip>

                          <AppTooltip content="重命名" side="top">
                            <button
                              type="button"
                              aria-label="重命名"
                              onClick={() => {
                                setEditingId(item.id);
                                setEditingName(item.name);
                              }}
                              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-black/70 text-white backdrop-blur-md transition-transform hover:scale-105 hover:bg-black/90"
                            >
                              <Pencil className="h-3 w-3" />
                            </button>
                          </AppTooltip>

                          <AppTooltip content="导出 .mxa" side="top">
                            <button
                              type="button"
                              aria-label="导出 MXA"
                              onClick={() => onExportLibraryItem(item)}
                              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-black/70 text-white backdrop-blur-md transition-transform hover:scale-105 hover:bg-black/90"
                            >
                              <Download className="h-3 w-3" />
                            </button>
                          </AppTooltip>

                          <AppTooltip content="删除" side="top">
                            <button
                              type="button"
                              aria-label="删除"
                              onClick={() => setPendingDeleteLocal(item)}
                              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-black/70 text-red-300 backdrop-blur-md transition-transform hover:scale-105 hover:bg-red-600 hover:text-white"
                            >
                              <Trash2 className="h-3 w-3" />
                            </button>
                          </AppTooltip>
                        </div>
                      </div>

                      <div className="mt-1.5 px-0.5">
                        {editingId === item.id ? (
                          <input
                            autoFocus
                            value={editingName}
                            onClick={(e) => e.stopPropagation()}
                            onChange={(e) => setEditingName(e.target.value)}
                            onBlur={() => void commitRename(item.id)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") void commitRename(item.id);
                              if (e.key === "Escape") setEditingId(null);
                            }}
                            className="w-full rounded-md border border-blue-500 bg-white px-1.5 py-0.5 text-xs font-normal text-neutral-900 outline-none dark:bg-neutral-950 dark:text-white"
                          />
                        ) : (
                          <AppTooltip content={item.name} side="bottom" className="w-full min-w-0">
                            <div className="w-full truncate text-[11px] font-medium text-neutral-900 dark:text-white">
                              {item.name}
                            </div>
                          </AppTooltip>
                        )}
                        {item.optimizeSummary && (
                          <AppTooltip
                            content={item.optimizeSummary}
                            side="bottom"
                            className="w-full min-w-0"
                          >
                            <div className="mt-0.5 w-full truncate font-mono text-[9.5px] text-emerald-600 dark:text-emerald-400">
                              {item.optimizeSummary}
                            </div>
                          </AppTooltip>
                        )}
                        <div className="mt-0.5 flex items-center justify-between text-[10px] font-normal text-neutral-400 tabular-nums">
                          <span>
                            {item.originalW}×{item.originalH}
                            {item.frameCount && item.frameCount > 1 ? ` · ${item.frameCount}F` : ""}
                          </span>
                          <span>{formatBytes(item.size)}</span>
                        </div>
                      </div>
                    </div>
                  );
                })}
          </div>
        )}
      </div>

      {/* Apple / iOS-Style Expanded Liquid Glass Card Folder Sheet */}
      <GlassDialog
        open={activeFolder !== null}
        onOpenChange={(open) => {
          if (!open) setOpenFolderKey(null);
        }}
      >
        <GlassDialogContent tint={0.95} className="w-[min(46rem,calc(100vw-2rem))] p-5">
          {displayFolder && (
            <>
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <GlassDialogTitle className="flex min-w-0 items-center gap-2 text-sm font-medium text-neutral-950 dark:text-white">
                    <Layers className="h-4 w-4 shrink-0 text-blue-600 dark:text-blue-400" />
                    <AppTooltip content={displayFolder.title} side="bottom" className="min-w-0 max-w-full">
                      <span className="block truncate">{displayFolder.title}</span>
                    </AppTooltip>
                    <span className="shrink-0 rounded-full bg-black/[0.06] px-2 py-0.5 font-mono text-[10px] font-normal text-neutral-600 dark:bg-white/[0.1] dark:text-neutral-300">
                      {displayFolder.items.length} 项
                    </span>
                  </GlassDialogTitle>
                  <GlassDialogDescription className="mt-1 text-xs font-normal text-neutral-500 dark:text-neutral-400">
                    自动聚合原图与各档优化版本，点击任意卡片进入创作台，或悬停一键上传键盘。
                  </GlassDialogDescription>
                </div>
                <GlassDialogClose
                  variant="quiet"
                  className="!h-8 !w-auto shrink-0 !px-3.5 !text-xs !font-normal"
                >
                  关闭
                </GlassDialogClose>
              </div>

              <div className="apple-scroll mt-4 grid max-h-[62vh] grid-cols-2 gap-3.5 overflow-y-auto pr-1 sm:grid-cols-3 md:grid-cols-4">
                {displayFolder.items.map((item) => {
                  const isOriginal = displayFolder.original?.id === item.id;
                  const cardHoverId = `folder-item:${item.id}`;
                  const shouldPlay = autoPlayCards || hoveredCardKey === cardHoverId;

                  return (
                    <div
                      key={item.id}
                      onMouseEnter={() => setHoveredCardKey(cardHoverId)}
                      onMouseLeave={() =>
                        setHoveredCardKey((cur) => (cur === cardHoverId ? null : cur))
                      }
                      onClick={() => {
                        setOpenFolderKey(null);
                        void onSelectLibraryItem(item);
                      }}
                      className="group min-w-0 cursor-pointer"
                    >
                      <div
                        className={`relative aspect-square w-full overflow-hidden rounded-xl bg-neutral-950 outline-1 -outline-offset-1 ${
                          isOriginal
                            ? "outline-blue-500/60 ring-1 ring-blue-500/30"
                            : "outline-black/10 dark:outline-white/12"
                        }`}
                      >
                        <LibraryCardPreview item={item} playing={shouldPlay} />

                        {isOriginal ? (
                          <span className="absolute top-1.5 left-1.5 rounded-full bg-blue-600/92 px-2 py-0.5 text-[10px] font-medium text-white backdrop-blur-md">
                            原图
                          </span>
                        ) : (
                          <span className="absolute top-1.5 left-1.5 rounded-full bg-emerald-600/90 px-2 py-0.5 text-[10px] font-medium text-white backdrop-blur-md">
                            {item.optimizeMeta?.presetLabel || (item.isPreset ? "已调参" : "优化版")}
                          </span>
                        )}

                        {item.optimizeMeta?.savedPercent && item.optimizeMeta.savedPercent > 0 ? (
                          <span className="absolute top-1.5 right-1.5 rounded-full bg-black/70 px-1.5 py-0.5 font-mono text-[9.5px] font-medium text-emerald-300 backdrop-blur-md tabular-nums">
                            -{item.optimizeMeta.savedPercent}%
                          </span>
                        ) : null}

                        <div
                          className="absolute inset-x-1.5 bottom-1.5 flex flex-wrap items-center justify-center gap-1 opacity-0 transition-opacity group-hover:opacity-100"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <AppTooltip content="直接原样上传键盘（不优化、原帧直传，支持排队）" side="top">
                            <button
                              type="button"
                              aria-label="直接上传键盘"
                              onClick={() => {
                                setOpenFolderKey(null);
                                void onDirectUploadLibraryItem(item);
                              }}
                              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-blue-600/95 text-white backdrop-blur-md transition-transform hover:scale-105 hover:bg-blue-500"
                            >
                              <Upload className="h-3 w-3" />
                            </button>
                          </AppTooltip>
                          <AppTooltip content="一键均衡优化并上传键盘（支持排队）" side="top">
                            <button
                              type="button"
                              aria-label="一键优化上传键盘"
                              onClick={() => {
                                setOpenFolderKey(null);
                                void onQuickUploadLibraryItem(item);
                              }}
                              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-indigo-600/95 text-white backdrop-blur-md transition-transform hover:scale-105 hover:bg-indigo-500"
                            >
                              <Zap className="h-3 w-3" />
                            </button>
                          </AppTooltip>
                          <AppTooltip content="瘦身对比调参后上传键盘" side="top">
                            <button
                              type="button"
                              aria-label="瘦身预览后上传"
                              onClick={() => {
                                setOpenFolderKey(null);
                                void onOptimizeUploadLibraryItem(item);
                              }}
                              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-emerald-600/95 text-white backdrop-blur-md transition-transform hover:scale-105 hover:bg-emerald-500"
                            >
                              <Sparkles className="h-3 w-3" />
                            </button>
                          </AppTooltip>
                          <AppTooltip content="导出 .mxa" side="top">
                            <button
                              type="button"
                              aria-label="导出 MXA"
                              onClick={() => onExportLibraryItem(item)}
                              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-black/70 text-white backdrop-blur-md transition-transform hover:scale-105 hover:bg-black/90"
                            >
                              <Download className="h-3 w-3" />
                            </button>
                          </AppTooltip>
                          <AppTooltip content="删除此版本" side="top">
                            <button
                              type="button"
                              aria-label="删除"
                              onClick={() => setPendingDeleteLocal(item)}
                              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-black/70 text-red-300 backdrop-blur-md transition-transform hover:scale-105 hover:bg-red-600 hover:text-white"
                            >
                              <Trash2 className="h-3 w-3" />
                            </button>
                          </AppTooltip>
                        </div>
                      </div>

                      <div className="mt-1.5 min-w-0 space-y-0.5 px-0.5">
                        <AppTooltip content={item.name} side="bottom" className="w-full min-w-0">
                          <div className="w-full truncate text-[11px] font-medium text-neutral-900 dark:text-white">
                            {item.name}
                          </div>
                        </AppTooltip>
                        {item.optimizeSummary ? (
                          <AppTooltip
                            content={item.optimizeSummary}
                            side="bottom"
                            className="w-full min-w-0"
                          >
                            <div className="w-full truncate font-mono text-[10px] text-emerald-600 dark:text-emerald-400">
                              {item.optimizeSummary}
                            </div>
                          </AppTooltip>
                        ) : isOriginal ? (
                          <div className="text-[10px] text-blue-600 dark:text-blue-400">
                            原始素材
                          </div>
                        ) : null}
                        <div className="flex items-center justify-between font-mono text-[10px] text-neutral-400 tabular-nums">
                          <span>
                            {item.originalW}×{item.originalH}
                            {item.frameCount && item.frameCount > 1 ? ` · ${item.frameCount}F` : ""}
                          </span>
                          <span>{formatBytes(item.size)}</span>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </GlassDialogContent>
      </GlassDialog>

      {/* Delete Device File Confirm */}
      <GlassDialog
        alert
        open={pendingDeleteDevice !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDeleteDevice(null);
        }}
      >
        <GlassDialogContent tint={0.9} className="w-[min(23rem,calc(100vw-2rem))] p-5">
          <GlassDialogTitle className="text-sm font-medium text-neutral-950 dark:text-white">
            删除键盘闪存文件？
          </GlassDialogTitle>
          <GlassDialogDescription className="mt-1.5 text-xs font-normal leading-relaxed text-neutral-600 dark:text-neutral-300">
            {pendingDeleteDevice && animDeviceFiles.length <= 1 ? (
              <span className="text-amber-600 dark:text-amber-400">
                {pendingDeleteDevice.name} 是键盘最后一个动画文件，删除后屏幕可能黑屏。
              </span>
            ) : (
              <>
                即将永久移除{" "}
                <span className="font-mono font-medium">{pendingDeleteDevice?.name}</span>（
                {formatBytes(pendingDeleteDevice?.size ?? 0)}）。
              </>
            )}
          </GlassDialogDescription>
          <GlassDialogFooter className="mt-5">
            <GlassDialogClose variant="quiet" className="!h-9 !text-xs !font-normal">
              取消
            </GlassDialogClose>
            <GlassDialogClose
              value="confirm"
              variant="destructive"
              className="!h-9 !text-xs !font-medium"
              onClick={() => {
                if (pendingDeleteDevice) {
                  void onDeleteDeviceFile(pendingDeleteDevice);
                  setPendingDeleteDevice(null);
                }
              }}
            >
              {isBusy ? "加入删除队列" : "确认删除"}
            </GlassDialogClose>
          </GlassDialogFooter>
        </GlassDialogContent>
      </GlassDialog>

      {/* Delete Local Item Confirm */}
      <GlassDialog
        alert
        open={pendingDeleteLocal !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDeleteLocal(null);
        }}
      >
        <GlassDialogContent tint={0.9} className="w-[min(23rem,calc(100vw-2rem))] p-5">
          <GlassDialogTitle className="text-sm font-medium text-neutral-950 dark:text-white">
            移除本地收藏？
          </GlassDialogTitle>
          <GlassDialogDescription className="mt-1.5 text-xs font-normal leading-relaxed text-neutral-600 dark:text-neutral-300">
            确定要彻底删除「{pendingDeleteLocal?.name}」吗？
          </GlassDialogDescription>
          <GlassDialogFooter className="mt-5">
            <GlassDialogClose variant="quiet" className="!h-9 !text-xs !font-normal">
              取消
            </GlassDialogClose>
            <GlassDialogClose
              value="confirm"
              variant="destructive"
              className="!h-9 !text-xs !font-medium"
              onClick={() => {
                if (pendingDeleteLocal) {
                  void onDeleteLibraryItem(pendingDeleteLocal.id);
                  setPendingDeleteLocal(null);
                }
              }}
            >
              删除
            </GlassDialogClose>
          </GlassDialogFooter>
        </GlassDialogContent>
      </GlassDialog>
    </section>
  );
}
