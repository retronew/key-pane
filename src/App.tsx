import { FileUp, RotateCcw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  GlassDialog,
  GlassDialogClose,
  GlassDialogContent,
  GlassDialogDescription,
  GlassDialogFooter,
  GlassDialogTitle,
} from "@/components/liquid-glass/glass-dialog";
import { GlassToaster, toast } from "@/components/liquid-glass/glass-toast";
import {
  type AppTheme,
  FloatingHeader,
  type QueueItemSummary,
  type WorkspaceView,
} from "@/components/FloatingHeader";
import {
  FlashOptimizerModal,
  type FlashOptimizerTarget,
} from "@/components/FlashOptimizerModal";
import {
  FlashSpaceReplaceModal,
  type PendingFlashOverflowUpload,
} from "@/components/FlashSpaceReplaceModal";
import { FloatingInspector } from "@/components/FloatingInspector";
import { StudioStage } from "@/components/StudioStage";
import {
  type DevicePreviewRecord,
  VaultView,
} from "@/components/VaultView";
import {
  type CompiledAnimation,
  type RenderedStudioBase,
  compileAnimation,
  encodeRgb565BE,
  exportFramesToGif,
  packAmkBinary,
  packMxaArchive,
  parseAmkBinary,
  renderStudioBaseFrames,
  triggerDownload,
  unpackMxaArchive,
} from "@/lib/amkCodec";
import { optimizeAmkFrames } from "@/lib/flashOptimizer";
import { computeBytesHash } from "@/lib/hash";
import { optimizerWorker } from "@/lib/optimizerWorkerClient";
import { onWasmOptimizerReady } from "@/lib/wasmOptimizer";
import {
  type ConnectedDeviceInfo,
  type SavedHidDeviceHint,
  generateAutoFileName,
  hidClient,
  sanitizeDosFileName,
} from "@/lib/hidProtocol";
import {
  type PendingOperationRecord,
  clearPendingOperation,
  deleteDevicePreview,
  deleteLibraryItem,
  getAllDevicePreviews,
  getAllLibraryItems,
  getPendingOperation,
  makeDevicePreviewKey,
  putDevicePreview,
  putLibraryItem,
  savePendingOperation,
} from "@/lib/libraryDb";
import { formatBytes, formatEta } from "@/lib/format";
import {
  decodeMediaBuffer,
  detectMediaType,
  generateThumbnail,
} from "@/lib/mediaImporter";
import {
  DEFAULT_EDIT_SETTINGS,
  SCREEN_PRESETS,
  type DecodedFrame,
  type DeviceFileEntry,
  type EditSettings,
  type EncodedAnimationStats,
  type FitMode,
  type LibraryItem,
  type LibraryOptimizeMeta,
  type ScreenSpec,
  type TransferProgress,
} from "@/types/screen";

interface InternalQueuedTask {
  id: string;
  label: string;
  dedupeKey?: string;
  /** Projected net change in keyboard flash bytes while this task is active or queued */
  reservedBytes?: number;
  run: () => Promise<void>;
}

const PREVIEW_REF_W = 240;
const EMPTY_FRAMES: DecodedFrame[] = [];
const STORAGE_LAST_DEVICE = "matrix-studio:last-device";
const STORAGE_AUTO_RECONNECT = "matrix-studio:auto-reconnect";
const STORAGE_MEASURED_BPS = "matrix-studio:measured-bps";
const STORAGE_FLASH_CAPACITY_MAP = "keypane:flash-capacity-map";
const STORAGE_ACTIVE_VIEW = "keypane:active-view";
const STORAGE_VAULT_TAB = "keypane:vault-tab";
const DEFAULT_FLASH_CAPACITY_MB = 15;

type VaultSubTab = "device" | "library";

function parseHashRoute(hash: string): { view: WorkspaceView; vaultTab?: VaultSubTab } | null {
  const clean = hash.replace(/^#\/?/, "").trim().toLowerCase();
  if (!clean) return null;
  if (clean === "studio" || clean === "editor") return { view: "studio" };
  if (clean === "flash" || clean === "device" || clean === "vault/device" || clean === "vault/flash") {
    return { view: "vault", vaultTab: "device" };
  }
  if (clean === "library" || clean === "vault/library" || clean === "local") {
    return { view: "vault", vaultTab: "library" };
  }
  if (clean === "vault") return { view: "vault" };
  return null;
}

function routeToHash(view: WorkspaceView, vaultTab: VaultSubTab): string {
  if (view === "studio") return "#/studio";
  return vaultTab === "library" ? "#/library" : "#/flash";
}

function loadInitialRoute(): { view: WorkspaceView; vaultTab: VaultSubTab } {
  let savedTab: VaultSubTab = "device";
  let savedView: WorkspaceView = "studio";
  try {
    const rawTab = localStorage.getItem(STORAGE_VAULT_TAB);
    if (rawTab === "device" || rawTab === "library") savedTab = rawTab;
    const rawView = localStorage.getItem(STORAGE_ACTIVE_VIEW);
    if (rawView === "studio" || rawView === "vault") savedView = rawView;
  } catch {
    // Ignore storage errors
  }

  if (typeof window !== "undefined") {
    const parsed = parseHashRoute(window.location.hash);
    if (parsed) {
      return {
        view: parsed.view,
        vaultTab: parsed.vaultTab ?? savedTab,
      };
    }
  }
  return { view: savedView, vaultTab: savedTab };
}

function cleanGroupStem(name: string): string {
  return (
    name
      .replace(/\.[^.]+$/, "")
      .replace(/(?:_已调参|_优化|_均衡|_轻度|_极限|_丝滑\s*VFR|_无缝短循环|_自定义优化)+$/i, "")
      .trim() || "未命名素材"
  );
}

function formatOptimizeSummary(meta: LibraryOptimizeMeta, frameCount: number): string {
  const parts: string[] = [meta.presetLabel];
  if (meta.trimStart !== undefined && meta.trimEnd !== undefined) {
    parts.push(`#${meta.trimStart + 1}–#${meta.trimEnd + 1}`);
  } else if (meta.targetFps && meta.targetFps > 0) {
    parts.push(`${meta.targetFps}FPS`);
  } else if (meta.targetFps === 0) {
    parts.push("原速");
  }
  if (meta.similarityThreshold !== undefined && meta.similarityThreshold > 0) {
    parts.push(`${meta.similarityThreshold.toFixed(1)}%`);
  }
  if (frameCount > 0) {
    parts.push(`${frameCount}F`);
  }
  if (meta.savedPercent && meta.savedPercent > 0) {
    parts.push(`-${meta.savedPercent}%`);
  }
  return parts.join(" · ");
}

function loadFlashCapacityMap(): Record<string, number> {
  try {
    const raw = localStorage.getItem(STORAGE_FLASH_CAPACITY_MAP);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 512) {
        out[k] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function saveFlashCapacityMap(map: Record<string, number>) {
  try {
    localStorage.setItem(STORAGE_FLASH_CAPACITY_MAP, JSON.stringify(map));
  } catch {
    // Ignore storage quota errors
  }
}

function makeDeviceCapacityKey(vendorId?: number, productId?: number): string {
  if (typeof vendorId === "number" && typeof productId === "number") {
    return `${vendorId.toString(16).padStart(4, "0")}:${productId.toString(16).padStart(4, "0")}`;
  }
  return "default";
}

function loadMeasuredSpeedBps(): number {
  try {
    const raw = Number(localStorage.getItem(STORAGE_MEASURED_BPS));
    return Number.isFinite(raw) && raw >= 1000 && raw <= 50_000 ? raw : 4_500;
  } catch {
    return 4_500;
  }
}

function loadSavedDeviceHint(): SavedHidDeviceHint | null {
  try {
    const raw = localStorage.getItem(STORAGE_LAST_DEVICE);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SavedHidDeviceHint>;
    if (typeof parsed.vendorId === "number" && typeof parsed.productId === "number") {
      return {
        vendorId: parsed.vendorId,
        productId: parsed.productId,
        productName: typeof parsed.productName === "string" ? parsed.productName : undefined,
      };
    }
    return null;
  } catch {
    return null;
  }
}

function saveDeviceHint(hint: SavedHidDeviceHint) {
  try {
    localStorage.setItem(STORAGE_LAST_DEVICE, JSON.stringify(hint));
  } catch {
    // Ignore storage quota errors
  }
}

function loadAutoReconnectPref(): boolean {
  try {
    const raw = localStorage.getItem(STORAGE_AUTO_RECONNECT);
    return raw === null ? true : raw === "1";
  } catch {
    return true;
  }
}

function computeFitScale(
  srcW: number,
  srcH: number,
  spec: ScreenSpec,
  mode: "cover" | "contain",
): number {
  const holeH = (spec.height / spec.width) * PREVIEW_REF_W;
  const sx = PREVIEW_REF_W / Math.max(1, srcW);
  const sy = holeH / Math.max(1, srcH);
  return Number((mode === "cover" ? Math.max(sx, sy) : Math.min(sx, sy)).toFixed(4));
}

export function App() {
  const [theme, setTheme] = useState<AppTheme>("light");
  const initialRoute = useMemo(() => loadInitialRoute(), []);
  const [activeView, setActiveView] = useState<WorkspaceView>(initialRoute.view);
  const [vaultTab, setVaultTab] = useState<VaultSubTab>(initialRoute.vaultTab);

  // Device & HID State
  const [connected, setConnected] = useState(false);
  const [deviceName, setDeviceName] = useState("");
  const [deviceCapacityKey, setDeviceCapacityKey] = useState("default");
  const [flashCapacityMap, setFlashCapacityMap] = useState<Record<string, number>>(
    loadFlashCapacityMap,
  );
  const [autoReconnect, setAutoReconnect] = useState<boolean>(loadAutoReconnectPref);
  const [lastDeviceName, setLastDeviceName] = useState<string>(
    () => loadSavedDeviceHint()?.productName ?? "",
  );
  const [hasAuxDisplay, setHasAuxDisplay] = useState(false);
  const [detectedSpec, setDetectedSpec] = useState<ScreenSpec | null>(null);
  const [screenSpec, setScreenSpec] = useState<ScreenSpec>(SCREEN_PRESETS[0]);
  const [deviceFiles, setDeviceFiles] = useState<DeviceFileEntry[]>([]);
  const [devicePreviews, setDevicePreviews] = useState<Record<string, DevicePreviewRecord>>({});
  const [optimizerTarget, setOptimizerTarget] = useState<FlashOptimizerTarget | null>(null);
  const [pendingOverflowUpload, setPendingOverflowUpload] =
    useState<PendingFlashOverflowUpload | null>(null);
  const [pendingRecoveryOp, setPendingRecoveryOp] = useState<PendingOperationRecord | null>(null);
  const [batchStatus, setBatchStatus] = useState<string | null>(null);
  const [loadingFiles, setLoadingFiles] = useState(false);
  const [transfer, setTransfer] = useState<TransferProgress | null>(null);
  const [activeTask, setActiveTask] = useState<{
    id: string;
    label: string;
    reservedBytes?: number;
  } | null>(null);
  const [queuedTasks, setQueuedTasks] = useState<
    Array<QueueItemSummary & { reservedBytes?: number }>
  >([]);
  const [measuredSpeedBps, setMeasuredSpeedBps] = useState<number>(loadMeasuredSpeedBps);
  const [wasmReadyTick, setWasmReadyTick] = useState(0);
  const [uploadResetKey, setUploadResetKey] = useState(0);

  // Local Library State
  const [libraryItems, setLibraryItems] = useState<LibraryItem[]>([]);

  // Active Studio Media State
  const [sourceFrames, setSourceFrames] = useState<DecodedFrame[]>([]);
  const [sourceName, setSourceName] = useState("");
  const [sourceSize, setSourceSize] = useState<{ width: number; height: number } | null>(null);
  const [sourceRawBuffer, setSourceRawBuffer] = useState<Uint8Array | null>(null);
  const [sourceMediaType, setSourceMediaType] = useState("image/gif");
  const [decodingPercent, setDecodingPercent] = useState<number | null>(null);
  const [settings, setSettings] = useState<EditSettings>({
    ...DEFAULT_EDIT_SETTINGS,
    targetFps: 15,
    deduplicateFrames: true,
  });
  const [targetFileName, setTargetFileName] = useState(() => generateAutoFileName("M"));
  const [renderedBase, setRenderedBase] = useState<RenderedStudioBase | null>(null);
  const [compiled, setCompiled] = useState<CompiledAnimation | null>(null);
  const [isDragOver, setIsDragOver] = useState(false);

  const abortRef = useRef<AbortController | null>(null);
  const hiddenFileInputRef = useRef<HTMLInputElement | null>(null);
  // Maps SHA-256 contentHash -> library item name for instant deduplication
  const libraryHashMapRef = useRef<Map<string, string>>(new Map());
  const deviceFilesRef = useRef<DeviceFileEntry[]>([]);
  const devicePreviewsRef = useRef<Record<string, DevicePreviewRecord>>({});
  const sourceGroupRef = useRef<{ groupId: string; groupName: string } | null>(null);
  const pendingRecoveryOpRef = useRef<PendingOperationRecord | null>(null);
  const taskQueueRef = useRef<InternalQueuedTask[]>([]);
  const activeTaskRef = useRef<InternalQueuedTask | null>(null);
  const queueRunningRef = useRef(false);
  const autoReconnectRef = useRef(autoReconnect);
  const manualDisconnectRef = useRef(false);
  const measuredSpeedBpsRef = useRef(measuredSpeedBps);
  const lastSpeedUpdateAtRef = useRef(0);

  const recordMeasuredSpeed = useCallback((bps: number) => {
    if (!Number.isFinite(bps) || bps <= 2000) return;
    measuredSpeedBpsRef.current = bps;
    const now = performance.now();
    if (now - lastSpeedUpdateAtRef.current >= 1000) {
      lastSpeedUpdateAtRef.current = now;
      setMeasuredSpeedBps(bps);
    }
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_ACTIVE_VIEW, activeView);
      localStorage.setItem(STORAGE_VAULT_TAB, vaultTab);
    } catch {
      // Ignore storage errors
    }
    const targetHash = routeToHash(activeView, vaultTab);
    if (window.location.hash !== targetHash) {
      // Push cleanly on navigation so browser Back/Forward jumps between #/studio, #/flash, #/library
      if (!window.location.hash) {
        window.history.replaceState(null, "", targetHash);
      } else {
        window.location.hash = targetHash;
      }
    }
  }, [activeView, vaultTab]);

  useEffect(() => {
    const onHashChange = () => {
      const parsed = parseHashRoute(window.location.hash);
      if (!parsed) return;
      setActiveView(parsed.view);
      if (parsed.vaultTab) setVaultTab(parsed.vaultTab);
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  useEffect(() => {
    deviceFilesRef.current = deviceFiles;
  }, [deviceFiles]);

  useEffect(() => {
    devicePreviewsRef.current = devicePreviews;
  }, [devicePreviews]);

  useEffect(() => {
    pendingRecoveryOpRef.current = pendingRecoveryOp;
  }, [pendingRecoveryOp]);

  useEffect(() => {
    autoReconnectRef.current = autoReconnect;
    try {
      localStorage.setItem(STORAGE_AUTO_RECONNECT, autoReconnect ? "1" : "0");
    } catch {
      // Ignore storage errors
    }
  }, [autoReconnect]);

  const isTransferring =
    transfer !== null &&
    (transfer.phase === "opening" ||
      transfer.phase === "transferring" ||
      transfer.phase === "closing");

  const isQueueBusy = isTransferring || activeTask !== null || queuedTasks.length > 0;

  const isOperationActive =
    isQueueBusy || batchStatus !== null || decodingPercent !== null;

  const syncQueueState = useCallback(() => {
    setQueuedTasks(
      taskQueueRef.current.map((t) => ({
        id: t.id,
        label: t.label,
        reservedBytes: t.reservedBytes,
      })),
    );
  }, []);

  const flashCapacityMb =
    flashCapacityMap[deviceCapacityKey] ?? DEFAULT_FLASH_CAPACITY_MB;
  const flashCapacityBytes =
    flashCapacityMb > 0 ? Math.round(flashCapacityMb * 1024 * 1024) : null;

  const deviceUsedBytes = useMemo(
    () => deviceFiles.reduce((sum, f) => sum + f.size, 0),
    [deviceFiles],
  );
  const queuedFlashDeltaBytes = useMemo(() => {
    let sum = activeTask?.reservedBytes ?? 0;
    for (const q of queuedTasks) {
      sum += q.reservedBytes ?? 0;
    }
    return sum;
  }, [activeTask, queuedTasks]);

  const remainingFlashBytes =
    flashCapacityBytes !== null
      ? flashCapacityBytes - Math.max(0, deviceUsedBytes + queuedFlashDeltaBytes)
      : null;

  const handleChangeFlashCapacityMb = useCallback(
    (nextMb: number) => {
      const normalized =
        nextMb <= 0 ? 0 : Math.max(1, Math.min(512, Math.round(nextMb * 10) / 10));
      setFlashCapacityMap((prev) => {
        const next = { ...prev, [deviceCapacityKey]: normalized };
        saveFlashCapacityMap(next);
        return next;
      });
      toast.success(
        normalized > 0
          ? `已设置当前设备闪存上限为 ${normalized} MB`
          : "已关闭当前设备闪存容量拦截（不限制）",
      );
    },
    [deviceCapacityKey],
  );

  const evaluateFlashSpace = useCallback(
    (
      fileName: string,
      nextBytes: number,
      replacingOldSize?: number,
    ):
      | { ok: true }
      | { ok: false; availableBytes: number; overflowBytes: number } => {
      if (flashCapacityBytes === null || !hidClient.isConnected) return { ok: true };
      const currentUsed = deviceFilesRef.current.reduce((sum, f) => sum + f.size, 0);
      let pendingDelta = activeTaskRef.current?.reservedBytes ?? 0;
      for (const t of taskQueueRef.current) {
        pendingDelta += t.reservedBytes ?? 0;
      }
      const existingSize =
        replacingOldSize !== undefined
          ? replacingOldSize
          : (deviceFilesRef.current.find(
              (f) => f.name.toUpperCase() === fileName.toUpperCase(),
            )?.size ?? 0);
      const delta = nextBytes - existingSize;
      if (delta <= 0) return { ok: true };

      const projectedBefore = Math.max(0, currentUsed + pendingDelta);
      const projectedAfter = projectedBefore + delta;
      if (projectedAfter > flashCapacityBytes) {
        return {
          ok: false,
          availableBytes: Math.max(0, flashCapacityBytes - projectedBefore),
          overflowBytes: projectedAfter - flashCapacityBytes,
        };
      }
      return { ok: true };
    },
    [flashCapacityBytes],
  );

  const drainHidQueue = useCallback(async () => {
    if (queueRunningRef.current) return;
    queueRunningRef.current = true;
    try {
      while (taskQueueRef.current.length > 0) {
        if (!hidClient.isConnected) {
          taskQueueRef.current = [];
          syncQueueState();
          break;
        }
        const next = taskQueueRef.current.shift();
        if (!next) break;
        activeTaskRef.current = next;
        setActiveTask({ id: next.id, label: next.label, reservedBytes: next.reservedBytes });
        syncQueueState();
        try {
          await next.run();
        } catch {
          // Individual tasks surface their own error toasts
        } finally {
          activeTaskRef.current = null;
          setActiveTask(null);
        }
      }
    } finally {
      queueRunningRef.current = false;
      activeTaskRef.current = null;
      setActiveTask(null);
      syncQueueState();
    }
  }, [syncQueueState]);

  /**
   * Queues any HID operation so concurrent clicks never lock out the UI.
   * Deduplicates identical pending/active tasks cleanly via `dedupeKey`.
   */
  const enqueueHidTask = useCallback(
    (
      label: string,
      run: () => Promise<void>,
      dedupeKey?: string,
      reservedBytes?: number,
    ): boolean => {
      if (dedupeKey) {
        if (
          activeTaskRef.current?.dedupeKey === dedupeKey ||
          taskQueueRef.current.some((t) => t.dedupeKey === dedupeKey)
        ) {
          toast.info(`「${label}」已在执行或排队中`);
          return false;
        }
      }
      const task: InternalQueuedTask = {
        id: `q_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        label,
        dedupeKey,
        reservedBytes,
        run,
      };
      const willWait = queueRunningRef.current || hidClient.isBusy;
      taskQueueRef.current.push(task);
      syncQueueState();
      if (willWait) {
        toast.info(`已加入队列（排第 ${taskQueueRef.current.length} 位）：${label}`);
      }
      void drainHidQueue();
      return true;
    },
    [drainHidQueue, syncQueueState],
  );

  const handleCancelQueuedTask = useCallback(
    (id: string) => {
      const target = taskQueueRef.current.find((t) => t.id === id);
      taskQueueRef.current = taskQueueRef.current.filter((t) => t.id !== id);
      syncQueueState();
      if (target) {
        toast.info(`已取消排队任务：${target.label}`);
      }
    },
    [syncQueueState],
  );

  const handleClearQueuedTasks = useCallback(() => {
    const count = taskQueueRef.current.length;
    taskQueueRef.current = [];
    syncQueueState();
    if (count > 0) {
      toast.info(`已清空 ${count} 个等待中的队列任务`);
    }
  }, [syncQueueState]);

  const resolveLatestDeviceFile = useCallback((file: DeviceFileEntry): DeviceFileEntry => {
    return (
      deviceFilesRef.current.find((f) => f.name.toUpperCase() === file.name.toUpperCase()) ?? file
    );
  }, []);

  useEffect(() => {
    document.documentElement.classList.toggle("dark", theme === "dark");
  }, [theme]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)
      ) {
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key.toLowerCase() === "t") {
        setTheme((prev) => (prev === "light" ? "dark" : "light"));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    void getAllLibraryItems()
      .then(async (items) => {
        const hydrated: LibraryItem[] = [];
        const hashMap = new Map<string, string>();
        for (const item of items) {
          let hash = item.contentHash;
          if (!hash && item.originalBuffer.length > 0) {
            hash = await computeBytesHash(item.originalBuffer);
            const updated = { ...item, contentHash: hash };
            void putLibraryItem(updated).catch(() => {});
            hydrated.push(updated);
          } else {
            hydrated.push(item);
          }
          if (hash && !hashMap.has(hash)) {
            hashMap.set(hash, item.name);
          }
        }
        libraryHashMapRef.current = hashMap;
        setLibraryItems(hydrated);
      })
      .catch(() => {});

    // Hydrate cached keyboard flash covers & live animations from IndexedDB
    void getAllDevicePreviews()
      .then((entries) => {
        const map: Record<string, DevicePreviewRecord> = {};
        for (const e of entries) {
          let frames: DecodedFrame[] = [];
          if (e.isFullAnim && e.rawBytes.length > 0) {
            try {
              frames = parseAmkBinary(e.rawBytes).frames;
            } catch {
              frames = [];
            }
          }
          map[e.key] = {
            key: e.key,
            width: e.width,
            height: e.height,
            totalFrames: e.totalFrames,
            isFullAnim: e.isFullAnim && frames.length > 0,
            thumbnail: e.thumbnail,
            frames,
            rawBytes: e.rawBytes,
            contentHash: e.contentHash,
          };
        }
        setDevicePreviews(map);
      })
      .catch(() => {});

    // Check for any operation interrupted by an abrupt close / refresh on the previous session
    void getPendingOperation()
      .then((op) => {
        if (op) {
          pendingRecoveryOpRef.current = op;
          setPendingRecoveryOp(op);
        }
      })
      .catch(() => {});

    hidClient.onDisconnect(() => {
      taskQueueRef.current = [];
      setQueuedTasks([]);
      activeTaskRef.current = null;
      setActiveTask(null);
      setConnected(false);
      setDeviceName("");
      setDeviceCapacityKey("default");
      setDeviceFiles([]);
      setHasAuxDisplay(false);
      setDetectedSpec(null);
      setTransfer(null);
      toast.warning("键盘已断开连接");
    });
  }, []);

  useEffect(() => {
    if (!isOperationActive) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "当前正在执行键盘闪存或数据处理操作，强行关闭可能导致中断或文件不完整！";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [isOperationActive]);

  // Reflect live transfer progress in the browser tab title so background tabs stay monitorable
  useEffect(() => {
    if (isTransferring && transfer) {
      const pct = Math.round(transfer.percent);
      const eta = transfer.etaSeconds > 0 ? ` · ${formatEta(transfer.etaSeconds)}` : "";
      const verb = transfer.direction === "upload" ? "写入" : "读取";
      document.title = `[${pct}%${eta}] ${verb} ${transfer.fileName} — KeyPane`;
    } else {
      document.title = "KeyPane — 键盘屏幕动画工作台";
    }
  }, [isTransferring, transfer]);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_MEASURED_BPS, String(Math.round(measuredSpeedBps)));
    } catch {
      // Ignore storage errors
    }
  }, [measuredSpeedBps]);

  useEffect(() => {
    return onWasmOptimizerReady(() => {
      setWasmReadyTick((t) => t + 1);
    });
  }, []);

  // Stage A: Non-blocking time-sliced visual render cache (ONLY runs when crop/rotate/filter/spec changes,
  // NEVER re-runs when user scrubs compression sliders!)
  useEffect(() => {
    if (sourceFrames.length === 0) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void renderStudioBaseFrames(
        sourceFrames,
        screenSpec,
        {
          fitMode: settings.fitMode,
          cropX: settings.cropX,
          cropY: settings.cropY,
          cropScale: settings.cropScale,
          cropScaleY: settings.cropScaleY,
          rotation: settings.rotation,
          brightness: settings.brightness,
          contrast: settings.contrast,
          invert: settings.invert,
          pixelated: settings.pixelated,
          dither: settings.dither,
          bgColor: settings.bgColor,
        },
        () => cancelled,
      ).then((base) => {
        if (cancelled || !base) return;
        optimizerWorker.uploadSession(
          "studio",
          base.rgb565Frames,
          base.baseDelays,
          base.width,
          base.height,
          base.magic,
          false,
        );
        setRenderedBase(base);
      });
    }, 65);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    sourceFrames,
    screenSpec,
    settings.fitMode,
    settings.cropX,
    settings.cropY,
    settings.cropScale,
    settings.cropScaleY,
    settings.rotation,
    settings.brightness,
    settings.contrast,
    settings.invert,
    settings.pixelated,
    settings.dither,
    settings.bgColor,
    wasmReadyTick,
  ]);

  // Stage B: Zero-jank off-main-thread Rust WebAssembly Worker compression
  useEffect(() => {
    if (sourceFrames.length === 0 || !renderedBase) return;
    let cancelled = false;

    const timer = window.setTimeout(() => {
      void optimizerWorker
        .optimize("studio", {
          trimStart: settings.trimStart,
          trimEnd: settings.trimEnd,
          speed: settings.speed,
          targetFps: settings.targetFps,
          deduplicateFrames: settings.deduplicateFrames,
          similarityThreshold: settings.similarityThreshold,
          maxFrames: settings.maxFrames,
          autoLoopTrim: settings.autoLoopTrim,
          dither: settings.dither,
        })
        .then((res) => {
          if (cancelled) return;
          if (!res) {
            // Fallback to main-thread compile only if Worker isn't supported
            if (typeof Worker === "undefined") {
              setCompiled(
                compileAnimation(sourceFrames, screenSpec, settings, measuredSpeedBpsRef.current),
              );
            }
            return;
          }
          const binary = new Uint8Array(res.binary);
          const previewFrames: DecodedFrame[] = res.keptIndices.map((idx, k) => ({
            delay: res.delays[k],
            imageData: renderedBase.previewImages[idx] ?? renderedBase.previewImages[0],
          }));
          const totalMs = res.delays.reduce((sum, d) => sum + d, 0);
          const durationSec = totalMs / 1000;
          const effectiveFps = durationSec > 0 ? res.keptIndices.length / durationSec : 0;

          setCompiled({
            binary,
            previewFrames,
            stats: {
              totalBytes: binary.length,
              rawFrameCount: res.rawFrameCount,
              outputFrameCount: res.keptIndices.length,
              dedupedCount: res.mergedSimilarCount + res.motionPrunedCount + res.loopTrimmedCount,
              loopTrimmedCount: res.loopTrimmedCount,
              usedWasm: res.usedWasm,
              durationSec,
              effectiveFps,
              estimatedUploadSec: Math.max(
                0.5,
                binary.length / Math.max(1000, measuredSpeedBpsRef.current),
              ),
            },
          });
        });
    }, 24);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [renderedBase, sourceFrames, screenSpec, settings]);

  const activeCompiled = sourceFrames.length > 0 ? compiled : null;
  const activeStats = useMemo<EncodedAnimationStats | null>(() => {
    if (!activeCompiled) return null;
    return {
      ...activeCompiled.stats,
      estimatedUploadSec: Math.max(
        0.5,
        activeCompiled.stats.totalBytes / Math.max(1000, measuredSpeedBps),
      ),
    };
  }, [activeCompiled, measuredSpeedBps]);

  const refreshDeviceFiles = useCallback(async (silent = false): Promise<DeviceFileEntry[]> => {
    if (!hidClient.isConnected) return [];
    setLoadingFiles(true);
    try {
      const files = await hidClient.listFiles();
      setDeviceFiles(files);
      if (!silent) {
        toast.success(`已刷新键盘闪存（${files.length} 个文件）`);
      }
      return files;
    } catch (err) {
      if (!silent) {
        toast.error("读取文件列表失败", {
          description: err instanceof Error ? err.message : String(err),
        });
      }
      return [];
    } finally {
      setLoadingFiles(false);
    }
  }, []);

  const autoScanQueueRef = useRef<((files: DeviceFileEntry[]) => void) | null>(null);

  const applyConnectedDevice = useCallback(
    async (info: ConnectedDeviceInfo, isAuto: boolean, autoScanCovers = true) => {
      manualDisconnectRef.current = false;
      setConnected(true);
      setDeviceName(info.productName);
      setDeviceCapacityKey(makeDeviceCapacityKey(info.vendorId, info.productId));
      setLastDeviceName(info.productName);
      setHasAuxDisplay(info.hasAuxDisplay);
      saveDeviceHint({
        vendorId: info.vendorId,
        productId: info.productId,
        productName: info.productName,
      });
      if (info.screenSpec.source === "device") {
        setDetectedSpec(info.screenSpec);
        setScreenSpec(info.screenSpec);
      }
      toast.success(isAuto ? `已自动连回上次设备：${info.productName}` : `已连接 ${info.productName}`, {
        description: `屏幕规格：${info.screenSpec.width}×${info.screenSpec.height} (${info.screenSpec.magic})`,
      });
      const files = await refreshDeviceFiles(true);
      if (autoScanCovers && files.length > 0 && !pendingRecoveryOpRef.current) {
        autoScanQueueRef.current?.(files);
      }
    },
    [refreshDeviceFiles],
  );

  // Silent auto-reconnect to last authorized keyboard on load + USB hot-plug auto-reconnect
  useEffect(() => {
    let cancelled = false;
    let hotPlugTimer: number | null = null;

    if (autoReconnectRef.current) {
      const hint = loadSavedDeviceHint();
      void hidClient.tryAutoReconnect(hint).then((info) => {
        if (!cancelled && info) {
          void applyConnectedDevice(info, true);
        }
      });
    }

    const unsubscribe = hidClient.onHotPlug((device) => {
      if (!autoReconnectRef.current || hidClient.isConnected) return;
      if (hotPlugTimer !== null) clearTimeout(hotPlugTimer);
      // Wait briefly for keyboard MCU Raw HID interface to finish USB enumeration
      hotPlugTimer = window.setTimeout(() => {
        if (cancelled || !autoReconnectRef.current || hidClient.isConnected) return;
        const hint = loadSavedDeviceHint();
        void hidClient.tryAutoReconnect(hint, device).then((info) => {
          if (!cancelled && info) {
            void applyConnectedDevice(info, true);
          }
        });
      }, 380);
    });

    return () => {
      cancelled = true;
      if (hotPlugTimer !== null) clearTimeout(hotPlugTimer);
      unsubscribe();
    };
  }, [applyConnectedDevice]);

  const handleConnect = async (autoScanCovers = true): Promise<boolean> => {
    try {
      const info = await hidClient.connect();
      await applyConnectedDevice(info, false, autoScanCovers);
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg !== "CANCELLED") {
        toast.error("连接设备失败", { description: msg });
      }
      return false;
    }
  };

  const handleToggleAutoReconnect = () => {
    setAutoReconnect((prev) => {
      const next = !prev;
      if (next) {
        toast.success("已开启自动连回上次设备");
        if (!hidClient.isConnected) {
          const hint = loadSavedDeviceHint();
          void hidClient.tryAutoReconnect(hint).then((info) => {
            if (info) void applyConnectedDevice(info, true);
          });
        }
      } else {
        toast.info("已关闭自动连回");
      }
      return next;
    });
  };

  const handleDisconnect = async () => {
    manualDisconnectRef.current = true;
    taskQueueRef.current = [];
    setQueuedTasks([]);
    abortRef.current?.abort();
    await hidClient.disconnect();
    setConnected(false);
    setDeviceName("");
    setDeviceCapacityKey("default");
    setDeviceFiles([]);
    setDetectedSpec(null);
    setHasAuxDisplay(false);
    toast.info("已断开键盘连接");
  };

  const handleSyncTime = async () => {
    enqueueHidTask(
      "同步辅助屏时间",
      async () => {
        try {
          await hidClient.syncDateTime();
          toast.success("键盘辅助屏时间同步成功");
        } catch (err) {
          toast.error("时间同步失败", {
            description: err instanceof Error ? err.message : String(err),
          });
        }
      },
      "sync_time",
    );
  };

  const loadDecodedIntoEditor = useCallback(
    (
      name: string,
      bytes: Uint8Array,
      mediaType: string,
      frames: DecodedFrame[],
      width: number,
      height: number,
      blueprint?: LibraryItem["blueprint"],
    ) => {
      setRenderedBase(null);
      setCompiled(null);
      setSourceFrames(frames);
      setSourceName(name);
      setSourceSize({ width, height });
      setSourceRawBuffer(bytes);
      setSourceMediaType(mediaType);
      setUploadResetKey((k) => k + 1);

      if (blueprint) {
        setSettings({
          ...DEFAULT_EDIT_SETTINGS,
          cropX: blueprint.cropX,
          cropY: blueprint.cropY,
          cropScale: blueprint.cropScale,
          cropScaleY: blueprint.cropScaleY,
          rotation: blueprint.rotation ?? 0,
          speed: blueprint.animSpeed,
          brightness: blueprint.animBrightness,
          contrast: blueprint.animContrast ?? 100,
          invert: blueprint.animInverted,
          fitMode: blueprint.fitMode ?? "cover",
          targetFps: blueprint.targetFps ?? 15,
          deduplicateFrames: blueprint.deduplicateFrames ?? true,
          similarityThreshold: blueprint.similarityThreshold ?? 0,
          autoLoopTrim: blueprint.autoLoopTrim ?? true,
          maxFrames: blueprint.maxFrames ?? 255,
          dither: blueprint.dither ?? false,
          pixelated: blueprint.pixelated ?? false,
          bgColor: blueprint.bgColor ?? "#000000",
          trimStart: 0,
          trimEnd: Math.max(0, frames.length - 1),
        });
      } else {
        const autoScale = computeFitScale(width, height, screenSpec, "cover");
        setSettings({
          ...DEFAULT_EDIT_SETTINGS,
          fitMode: "cover",
          cropX: 0,
          cropY: 0,
          cropScale: autoScale,
          targetFps: frames.length > 20 ? 15 : 0,
          deduplicateFrames: true,
          trimStart: 0,
          trimEnd: Math.max(0, frames.length - 1),
        });
      }

      setTargetFileName(generateAutoFileName("M"));
      setActiveView("studio");
    },
    [screenSpec],
  );

  /**
   * Saves an item into the Local Library with SHA-256 content-hash deduplication.
   * Identical binary content (even under different filenames) is skipped cleanly.
   */
  const archiveItemWithHashDedup = useCallback(
    async (
      draft: Omit<LibraryItem, "id" | "contentHash">,
      precomputedHash?: string,
    ): Promise<{ added: boolean; duplicateName?: string; item?: LibraryItem; hash: string }> => {
      const hash = precomputedHash || (await computeBytesHash(draft.originalBuffer));
      const existingName = libraryHashMapRef.current.get(hash);
      if (existingName && !draft.isPreset) {
        return { added: false, duplicateName: existingName, hash };
      }

      const fullItem: LibraryItem = {
        ...draft,
        id: `lib_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        contentHash: hash,
      };
      if (!draft.isPreset) {
        libraryHashMapRef.current.set(hash, fullItem.name);
      }
      await putLibraryItem(fullItem);
      setLibraryItems((prev) => [fullItem, ...prev]);
      return { added: true, item: fullItem, hash };
    },
    [],
  );

  const handleImportLocalFiles = useCallback(
    async (fileList: FileList | File[]) => {
      const files = Array.from(fileList);
      if (files.length === 0) return;

      let importedCount = 0;
      let dedupSkipped = 0;
      let lastItem: {
        name: string;
        originalBuffer: Uint8Array;
        type: string;
        blueprint?: LibraryItem["blueprint"];
      } | null = null;
      let lastDecoded: {
        frames: DecodedFrame[];
        width: number;
        height: number;
        mediaType: string;
        truncatedWarning?: string;
      } | null = null;

      setDecodingPercent(0);
      try {
        for (let i = 0; i < files.length; i++) {
          const file = files[i];
          const ext = file.name.split(".").pop()?.toLowerCase() ?? "";

          if (ext === "mxa" || ext === "mxal") {
            const bytes = new Uint8Array(await file.arrayBuffer());
            const entries = unpackMxaArchive(bytes);
            for (const entry of entries) {
              const res = await archiveItemWithHashDedup(entry);
              if (res.added) importedCount++;
              else dedupSkipped++;
              lastItem = entry;
            }
            continue;
          }

          if (file.size > 60 * 1024 * 1024) {
            toast.warning(`跳过超大文件: ${file.name} (> 60MB)`);
            continue;
          }

          const bytes = new Uint8Array(await file.arrayBuffer());
          const mediaType = detectMediaType(bytes, file.name, file.type);
          const decoded = await decodeMediaBuffer(bytes, mediaType, (pct) => {
            setDecodingPercent(Math.round(((i + pct / 100) / files.length) * 100));
          });

          const thumb = decoded.frames[0] ? generateThumbnail(decoded.frames[0].imageData) : "";
          const draft: Omit<LibraryItem, "id" | "contentHash"> = {
            name: file.name,
            timestamp: Date.now(),
            size: bytes.length,
            type: decoded.mediaType,
            originalW: decoded.width,
            originalH: decoded.height,
            frameCount: decoded.frames.length,
            thumbnail: thumb,
            originalBuffer: bytes,
            isPreset: false,
          };

          const res = await archiveItemWithHashDedup(draft);
          if (res.added) importedCount++;
          else dedupSkipped++;
          lastItem = draft;
          lastDecoded = decoded;
        }

        if (lastItem) {
          if (lastDecoded) {
            loadDecodedIntoEditor(
              lastItem.name,
              lastItem.originalBuffer,
              lastDecoded.mediaType,
              lastDecoded.frames,
              lastDecoded.width,
              lastDecoded.height,
            );
            if (lastDecoded.truncatedWarning) {
              toast.warning(lastDecoded.truncatedWarning);
            }
          } else {
            const decoded = await decodeMediaBuffer(lastItem.originalBuffer, lastItem.type);
            loadDecodedIntoEditor(
              lastItem.name,
              lastItem.originalBuffer,
              decoded.mediaType,
              decoded.frames,
              decoded.width,
              decoded.height,
              lastItem.blueprint,
            );
          }
          if (dedupSkipped > 0 && importedCount > 0) {
            toast.success(`已新增 ${importedCount} 个素材，哈希去重跳过 ${dedupSkipped} 个重复文件`);
          } else if (dedupSkipped > 0) {
            toast.info(`已载入编辑（本地库已存在相同内容，自动哈希去重）`);
          } else {
            toast.success(`已载入 ${importedCount} 个素材`);
          }
        }
      } catch (err) {
        toast.error("解析文件失败", {
          description: err instanceof Error ? err.message : String(err),
        });
      } finally {
        setDecodingPercent(null);
      }
    },
    [archiveItemWithHashDedup, loadDecodedIntoEditor],
  );

  const handleSelectLibraryItem = async (item: LibraryItem) => {
    sourceGroupRef.current = {
      groupId: item.groupId || item.id,
      groupName: item.groupName || cleanGroupStem(item.name),
    };
    setActiveView("studio");
    setDecodingPercent(0);
    try {
      const decoded = await decodeMediaBuffer(item.originalBuffer, item.type, (p) =>
        setDecodingPercent(p),
      );
      loadDecodedIntoEditor(
        item.name,
        item.originalBuffer,
        decoded.mediaType,
        decoded.frames,
        decoded.width,
        decoded.height,
        item.blueprint,
      );
    } catch (err) {
      toast.error("加载素材失败", {
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setDecodingPercent(null);
    }
  };

  const cacheDeviceBytes = useCallback(
    async (file: DeviceFileEntry, bytes: Uint8Array, isFullAnim: boolean) => {
      const parsed = parseAmkBinary(bytes);
      const thumb = parsed.frames[0] ? generateThumbnail(parsed.frames[0].imageData) : "";
      const key = makeDevicePreviewKey(file.name, file.size);
      const full = isFullAnim || parsed.frames.length >= parsed.declaredFrameCount;
      const contentHash = full ? await computeBytesHash(bytes) : undefined;
      const record: DevicePreviewRecord = {
        key,
        width: parsed.width,
        height: parsed.height,
        totalFrames: parsed.declaredFrameCount || parsed.frames.length,
        isFullAnim: full,
        thumbnail: thumb,
        frames: parsed.frames,
        rawBytes: bytes,
        contentHash,
      };
      setDevicePreviews((prev) => ({ ...prev, [key]: record }));
      await putDevicePreview({
        key,
        name: file.name,
        size: file.size,
        width: record.width,
        height: record.height,
        totalFrames: record.totalFrames,
        isFullAnim: record.isFullAnim,
        thumbnail: record.thumbnail,
        rawBytes: bytes,
        contentHash,
        updatedAt: Date.now(),
      }).catch(() => {});

      // Auto-archive every complete keyboard flash animation to Local Library with SHA-256 deduplication!
      if (full && contentHash) {
        await archiveItemWithHashDedup(
          {
            name: file.name,
            timestamp: Date.now(),
            size: bytes.length,
            type: "amk_bin",
            originalW: record.width,
            originalH: record.height,
            frameCount: record.totalFrames,
            thumbnail: record.thumbnail,
            originalBuffer: bytes,
            isPreset: false,
          },
          contentHash,
        ).catch(() => {});
      }

      return record;
    },
    [archiveItemWithHashDedup],
  );

  /**
   * Batch ultra-fast cover scan: reads ONLY 20B header + Frame 0 (~32KB) per uncached file!
   */
  const scanDeviceCovers = useCallback(
    async (fileList: DeviceFileEntry[], silentIfAllCached = false) => {
      if (!hidClient.isConnected || hidClient.isBusy) return;
      const targets = fileList.filter((f) => {
        if (f.isSystem) return false;
        const existing = devicePreviewsRef.current[makeDevicePreviewKey(f.name, f.size)];
        return !existing?.thumbnail;
      });
      if (targets.length === 0) {
        if (!silentIfAllCached) {
          toast.info("全部闪存文件封面已加载完毕");
        }
        return;
      }

      const controller = new AbortController();
      abortRef.current = controller;
      let doneCount = 0;
      await savePendingOperation({
        kind: "scan_covers",
        label: `批量扫描键盘闪存封面（待扫描 ${targets.length} 个文件）`,
        startedAt: Date.now(),
      }).catch(() => {});
      try {
        for (let i = 0; i < targets.length; i++) {
          const file = targets[i];
          setBatchStatus(`自动扫描封面 ${i + 1}/${targets.length} · ${file.name}`);
          const { bytes, isFullFile } = await hidClient.readFileFirstFrame(
            file,
            (p) => {
              setTransfer({
                ...p,
                message: `扫描封面 (${i + 1}/${targets.length}) ${file.name}`,
              });
              recordMeasuredSpeed(p.bytesPerSec);
            },
            controller.signal,
          );
          try {
            await cacheDeviceBytes(file, bytes, isFullFile);
            doneCount++;
          } catch {
            // Skip non-ANIM binary files gracefully
          }
        }
        if (doneCount > 0) {
          toast.success(`已完成 ${doneCount} 个闪存封面扫描`);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg === "ABORTED") {
          toast.info(`已中止扫描（已缓存 ${doneCount} 个封面）`);
        } else {
          toast.error("批量扫描失败", { description: msg });
        }
      } finally {
        await clearPendingOperation().catch(() => {});
        abortRef.current = null;
        setTransfer(null);
        setBatchStatus(null);
      }
    },
    [cacheDeviceBytes, recordMeasuredSpeed],
  );

  useEffect(() => {
    autoScanQueueRef.current = (files) => {
      enqueueHidTask(
        "自动扫描闪存封面",
        () => scanDeviceCovers(files, true),
        "scan_covers",
      );
    };
  }, [enqueueHidTask, scanDeviceCovers]);

  const handleScanAllDeviceCovers = async () => {
    enqueueHidTask(
      "极速扫封面",
      () => scanDeviceCovers(deviceFilesRef.current, false),
      "scan_covers",
    );
  };

  /**
   * Batch full animation load: reads all frames for every uncached flash file so all cards animate live!
   */
  const runLoadAllDeviceAnimations = async (overrideFiles?: DeviceFileEntry[]) => {
    const sourceList = overrideFiles ?? deviceFilesRef.current;
    const targets = sourceList.filter((f) => {
      if (f.isSystem) return false;
      const existing = devicePreviewsRef.current[makeDevicePreviewKey(f.name, f.size)];
      return !existing?.isFullAnim;
    });
    if (targets.length === 0) {
      toast.info("全部闪存动图已在本地缓存并实时播放中");
      return;
    }

    const controller = new AbortController();
    abortRef.current = controller;
    let doneCount = 0;
    await savePendingOperation({
      kind: "load_all_anims",
      label: `批量加载全部闪存动图（剩余 ${targets.length} 个文件）`,
      startedAt: Date.now(),
    }).catch(() => {});
    try {
      for (let i = 0; i < targets.length; i++) {
        const file = targets[i];
        setBatchStatus(`加载动图 ${i + 1}/${targets.length} · ${file.name}`);
        const bytes = await hidClient.readFile(
          file,
          (p) => {
            setTransfer({
              ...p,
              message: `加载动图 (${i + 1}/${targets.length}) ${file.name}`,
            });
            recordMeasuredSpeed(p.bytesPerSec);
          },
          controller.signal,
        );
        try {
          await cacheDeviceBytes(file, bytes, true);
          doneCount++;
        } catch {
          // Skip invalid files
        }
      }
      toast.success(`已加载并缓存 ${doneCount} 个闪存动图`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg === "ABORTED") {
        toast.info(`已中止加载（已缓存 ${doneCount} 个动图）`);
      } else {
        toast.error("加载全部动图失败", { description: msg });
      }
    } finally {
      await clearPendingOperation().catch(() => {});
      abortRef.current = null;
      setTransfer(null);
      setBatchStatus(null);
    }
  };

  const handleLoadAllDeviceAnimations = async () => {
    enqueueHidTask(
      "加载全部闪存动图",
      () => runLoadAllDeviceAnimations(),
      "load_all_anims",
    );
  };

  /**
   * 1-click backup of all keyboard flash animations into Local Library with SHA-256 hash deduplication.
   * Reuses already-cached full binaries without redundant HID reads!
   */
  const runSyncAllDeviceToLibrary = async (overrideFiles?: DeviceFileEntry[]) => {
    const sourceList = overrideFiles ?? deviceFilesRef.current;
    const targets = sourceList.filter((f) => !f.isSystem);
    if (targets.length === 0) {
      toast.info("键盘闪存中没有可备份的动画文件");
      return;
    }

    const controller = new AbortController();
    abortRef.current = controller;
    let addedCount = 0;
    let dupCount = 0;
    await savePendingOperation({
      kind: "sync_library",
      label: `闪存动画批量转存到本地收藏库（共 ${targets.length} 个文件）`,
      startedAt: Date.now(),
    }).catch(() => {});

    try {
      for (let i = 0; i < targets.length; i++) {
        const file = targets[i];
        const key = makeDevicePreviewKey(file.name, file.size);
        const existing = devicePreviewsRef.current[key];

        if (existing?.isFullAnim && existing.rawBytes.length > 0) {
          const res = await archiveItemWithHashDedup(
            {
              name: file.name,
              timestamp: Date.now(),
              size: existing.rawBytes.length,
              type: "amk_bin",
              originalW: existing.width,
              originalH: existing.height,
              frameCount: existing.totalFrames,
              thumbnail: existing.thumbnail,
              originalBuffer: existing.rawBytes,
              isPreset: false,
            },
            existing.contentHash,
          );
          if (res.added) addedCount++;
          else dupCount++;
          continue;
        }

        setBatchStatus(`同步备份 ${i + 1}/${targets.length} · ${file.name}`);
        const bytes = await hidClient.readFile(
          file,
          (p) => {
            setTransfer({
              ...p,
              message: `同步到本地库 (${i + 1}/${targets.length}) ${file.name}`,
            });
            recordMeasuredSpeed(p.bytesPerSec);
          },
          controller.signal,
        );
        try {
          const hash = await computeBytesHash(bytes);
          const existedBefore = libraryHashMapRef.current.has(hash);
          await cacheDeviceBytes(file, bytes, true);
          if (existedBefore) dupCount++;
          else addedCount++;
        } catch {
          // Skip non-animation binary files
        }
      }

      if (addedCount > 0 && dupCount > 0) {
        toast.success(`已转存到本地收藏库：新增 ${addedCount} 个，哈希去重跳过 ${dupCount} 个`);
      } else if (addedCount > 0) {
        toast.success(`已将 ${addedCount} 个闪存动画转存到本地收藏库`);
      } else {
        toast.info(`全部 ${dupCount} 个文件已在本地收藏库中（SHA-256 哈希去重）`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg === "ABORTED") {
        toast.info(`已中止同步（已新增 ${addedCount} 个，去重 ${dupCount} 个）`);
      } else {
        toast.error("同步到本地库失败", { description: msg });
      }
    } finally {
      await clearPendingOperation().catch(() => {});
      abortRef.current = null;
      setTransfer(null);
      setBatchStatus(null);
    }
  };

  const handleSyncAllDeviceToLibrary = async () => {
    enqueueHidTask(
      "批量转存到本地库",
      () => runSyncAllDeviceToLibrary(),
      "sync_library",
    );
  };

  const handleArchiveSingleDeviceFile = async (file: DeviceFileEntry) => {
    const key = makeDevicePreviewKey(file.name, file.size);
    const cached = devicePreviewsRef.current[key];

    if (cached?.isFullAnim && cached.rawBytes.length > 0) {
      const res = await archiveItemWithHashDedup(
        {
          name: file.name,
          timestamp: Date.now(),
          size: cached.rawBytes.length,
          type: "amk_bin",
          originalW: cached.width,
          originalH: cached.height,
          frameCount: cached.totalFrames,
          thumbnail: cached.thumbnail,
          originalBuffer: cached.rawBytes,
          isPreset: false,
        },
        cached.contentHash,
      );
      if (res.added) toast.success(`已转存 ${file.name} 到本地收藏库`);
      else toast.info(`本地库已存在相同内容（${res.duplicateName}），已自动哈希去重`);
      return;
    }

    enqueueHidTask(
      `转存本地库 · ${file.name}`,
      async () => {
        const latest = resolveLatestDeviceFile(file);
        const controller = new AbortController();
        abortRef.current = controller;
        try {
          const bytes = await hidClient.readFile(
            latest,
            (p) => {
              setTransfer(p);
              recordMeasuredSpeed(p.bytesPerSec);
            },
            controller.signal,
          );
          const hash = await computeBytesHash(bytes);
          const existedName = libraryHashMapRef.current.get(hash);
          await cacheDeviceBytes(latest, bytes, true);
          if (existedName) {
            toast.info(`本地库已存在相同内容（${existedName}），已自动哈希去重`);
          } else {
            toast.success(`已转存 ${latest.name} 到本地收藏库`);
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg !== "ABORTED") toast.error("转存失败", { description: msg });
        } finally {
          abortRef.current = null;
          setTransfer(null);
        }
      },
      `archive:${file.name}`,
    );
  };

  const handleLoadSingleDeviceAnim = async (file: DeviceFileEntry) => {
    enqueueHidTask(
      `加载动图 · ${file.name}`,
      async () => {
        const latest = resolveLatestDeviceFile(file);
        const controller = new AbortController();
        abortRef.current = controller;
        try {
          const bytes = await hidClient.readFile(
            latest,
            (p) => {
              setTransfer(p);
              recordMeasuredSpeed(p.bytesPerSec);
            },
            controller.signal,
          );
          await cacheDeviceBytes(latest, bytes, true);
          toast.success(`已加载 ${latest.name} 完整动图`);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg === "ABORTED") toast.info("已中止加载");
          else toast.error("读取动图失败", { description: msg });
        } finally {
          abortRef.current = null;
          setTransfer(null);
        }
      },
      `load_anim:${file.name}`,
    );
  };

  const handleOpenDeviceFileInStudio = async (file: DeviceFileEntry) => {
    const key = makeDevicePreviewKey(file.name, file.size);
    const cached = devicePreviewsRef.current[key];
    // Instant 0ms open if full animation is already cached!
    if (cached?.isFullAnim && cached.frames.length > 0) {
      loadDecodedIntoEditor(
        file.name,
        cached.rawBytes,
        "amk_bin",
        cached.frames,
        cached.width,
        cached.height,
      );
      setTargetFileName(sanitizeDosFileName(file.name));
      return;
    }

    enqueueHidTask(
      `提取编辑 · ${file.name}`,
      async () => {
        const latest = resolveLatestDeviceFile(file);
        const controller = new AbortController();
        abortRef.current = controller;
        try {
          const bytes = await hidClient.readFile(
            latest,
            (p) => {
              setTransfer(p);
              recordMeasuredSpeed(p.bytesPerSec);
            },
            controller.signal,
          );

          setDecodingPercent(50);
          const record = await cacheDeviceBytes(latest, bytes, true);
          loadDecodedIntoEditor(
            latest.name,
            bytes,
            "amk_bin",
            record.frames,
            record.width,
            record.height,
          );
          setTargetFileName(sanitizeDosFileName(latest.name));
          toast.success(`已载入 ${latest.name}（${record.frames.length} 帧）`);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg === "ABORTED") {
            toast.info("已安全中止读取");
          } else {
            toast.error("读取键盘文件失败", { description: msg });
          }
        } finally {
          abortRef.current = null;
          setTransfer(null);
          setDecodingPercent(null);
        }
      },
      `open:${file.name}`,
    );
  };

  const handleExportDeviceFileGif = async (file: DeviceFileEntry) => {
    const key = makeDevicePreviewKey(file.name, file.size);
    const cached = devicePreviewsRef.current[key];
    if (cached?.isFullAnim && cached.frames.length > 0) {
      const gifBytes = exportFramesToGif(cached.frames);
      const base = file.name.replace(/\.[^.]+$/, "");
      triggerDownload(gifBytes, `${base}.gif`, "image/gif");
      toast.success(`已导出 ${base}.gif`);
      return;
    }

    enqueueHidTask(
      `转存 GIF · ${file.name}`,
      async () => {
        const latest = resolveLatestDeviceFile(file);
        const controller = new AbortController();
        abortRef.current = controller;
        let frames: DecodedFrame[] | null = null;
        try {
          const bytes = await hidClient.readFile(
            latest,
            (p) => {
              setTransfer(p);
              recordMeasuredSpeed(p.bytesPerSec);
            },
            controller.signal,
          );
          const record = await cacheDeviceBytes(latest, bytes, true);
          frames = record.frames;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg !== "ABORTED") toast.error("读取文件失败", { description: msg });
          return;
        } finally {
          abortRef.current = null;
          setTransfer(null);
        }

        if (frames && frames.length > 0) {
          const gifBytes = exportFramesToGif(frames);
          const base = latest.name.replace(/\.[^.]+$/, "");
          triggerDownload(gifBytes, `${base}.gif`, "image/gif");
          toast.success(`已导出 ${base}.gif`);
        }
      },
      `export_gif:${file.name}`,
    );
  };

  const handleDownloadDeviceFileRaw = async (file: DeviceFileEntry) => {
    const key = makeDevicePreviewKey(file.name, file.size);
    const cached = devicePreviewsRef.current[key];
    if (cached?.isFullAnim && cached.rawBytes.length === file.size) {
      triggerDownload(cached.rawBytes, file.name);
      toast.success(`已导出原始文件 ${file.name}`);
      return;
    }

    enqueueHidTask(
      `下载原始文件 · ${file.name}`,
      async () => {
        const latest = resolveLatestDeviceFile(file);
        const controller = new AbortController();
        abortRef.current = controller;
        try {
          const bytes = await hidClient.readFile(
            latest,
            (p) => {
              setTransfer(p);
              recordMeasuredSpeed(p.bytesPerSec);
            },
            controller.signal,
          );
          await cacheDeviceBytes(latest, bytes, true).catch(() => {});
          triggerDownload(bytes, latest.name);
          toast.success(`已导出原始文件 ${latest.name}`);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg === "ABORTED") {
            toast.info("已中止下载");
          } else {
            toast.error("提取失败", { description: msg });
          }
        } finally {
          abortRef.current = null;
          setTransfer(null);
        }
      },
      `download_raw:${file.name}`,
    );
  };

  const handleOptimizeDeviceFile = async (file: DeviceFileEntry) => {
    const key = makeDevicePreviewKey(file.name, file.size);
    const cached = devicePreviewsRef.current[key];

    if (cached?.isFullAnim && cached.frames.length > 0) {
      let magic: ScreenSpec["magic"] = "ANIM";
      try {
        magic = parseAmkBinary(cached.rawBytes).magic;
      } catch {
        magic = "ANIM";
      }
      setOptimizerTarget({
        file,
        width: cached.width,
        height: cached.height,
        magic,
        frames: cached.frames,
      });
      return;
    }

    enqueueHidTask(
      `读取优化 · ${file.name}`,
      async () => {
        const latest = resolveLatestDeviceFile(file);
        const controller = new AbortController();
        abortRef.current = controller;
        try {
          const bytes = await hidClient.readFile(
            latest,
            (p) => {
              setTransfer({ ...p, message: `读取 ${latest.name} 准备智能优化...` });
              recordMeasuredSpeed(p.bytesPerSec);
            },
            controller.signal,
          );
          const parsed = parseAmkBinary(bytes);
          await cacheDeviceBytes(latest, bytes, true);
          setOptimizerTarget({
            file: latest,
            width: parsed.width,
            height: parsed.height,
            magic: parsed.magic,
            frames: parsed.frames,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg !== "ABORTED") {
            toast.error("读取文件失败", { description: msg });
          }
        } finally {
          abortRef.current = null;
          setTransfer(null);
        }
      },
      `optimize_read:${file.name}`,
    );
  };

  const resolveLibraryTargetFileName = useCallback((item: LibraryItem): string => {
    const rawStem = item.name.replace(/\.[^.]+$/, "");
    const asciiStem = rawStem.replace(/[^a-zA-Z0-9_-]/g, "").toUpperCase();
    const existingNames = new Set(deviceFilesRef.current.map((f) => f.name.toUpperCase()));
    if (asciiStem.length >= 2 && asciiStem.length <= 8) {
      const candidate = sanitizeDosFileName(`${asciiStem}.CRS`);
      if (!existingNames.has(candidate.toUpperCase())) {
        return candidate;
      }
    }
    let generated = generateAutoFileName("L");
    for (let i = 0; i < 6 && existingNames.has(generated.toUpperCase()); i++) {
      generated = generateAutoFileName("L");
    }
    return generated;
  }, []);

  const prepareLibraryItemForHardware = useCallback(
    async (item: LibraryItem): Promise<{
      frames: DecodedFrame[];
      unoptimizedBytes: number;
      targetFileName: string;
      speed: number;
      dither: boolean;
    }> => {
      const bytes =
        item.originalBuffer instanceof Uint8Array
          ? item.originalBuffer
          : new Uint8Array(item.originalBuffer);
      const decoded = await decodeMediaBuffer(bytes, item.type);
      const { width, height } = screenSpec;
      const bp = item.blueprint;

      let hwFrames: DecodedFrame[];
      if (!bp && decoded.mediaType === "amk_bin" && decoded.width === width && decoded.height === height) {
        hwFrames = decoded.frames;
      } else {
        const visual = bp
          ? {
              fitMode: bp.fitMode ?? ("cover" as const),
              cropX: bp.cropX,
              cropY: bp.cropY,
              cropScale: bp.cropScale,
              cropScaleY: bp.cropScaleY,
              rotation: bp.rotation ?? 0,
              brightness: bp.animBrightness,
              contrast: bp.animContrast ?? 100,
              invert: bp.animInverted,
              pixelated: bp.pixelated ?? false,
              dither: bp.dither ?? false,
              bgColor: bp.bgColor ?? "#000000",
            }
          : {
              fitMode: "cover" as const,
              cropX: 0,
              cropY: 0,
              cropScale: computeFitScale(decoded.width, decoded.height, screenSpec, "cover"),
              cropScaleY: undefined,
              rotation: 0,
              brightness: 100,
              contrast: 100,
              invert: false,
              pixelated: false,
              dither: false,
              bgColor: "#000000",
            };

        const rendered = await renderStudioBaseFrames(decoded.frames, screenSpec, visual, () => false);
        if (!rendered || rendered.previewImages.length === 0) {
          throw new Error("素材渲染失败");
        }
        hwFrames = rendered.previewImages.map((imageData, i) => ({
          delay: rendered.baseDelays[i] || 100,
          imageData,
        }));
      }

      const unoptimizedBytes = 20 + hwFrames.length * (2 + width * height * 2);
      return {
        frames: hwFrames,
        unoptimizedBytes,
        targetFileName: resolveLibraryTargetFileName(item),
        speed: bp?.animSpeed ?? 1,
        dither: bp?.dither ?? false,
      };
    },
    [resolveLibraryTargetFileName, screenSpec],
  );

  const enqueueDirectBinaryUpload = useCallback(
    (
      safeName: string,
      binary: Uint8Array,
      taskLabel: string,
      successDesc?: string,
      skipSpaceCheck = false,
    ): boolean => {
      if (!skipSpaceCheck) {
        const space = evaluateFlashSpace(safeName, binary.length);
        if (!space.ok) {
          setPendingOverflowUpload({
            safeName,
            binary: binary.slice(),
            taskLabel,
            successDesc,
            requiredBytes: binary.length,
            availableBytes: space.availableBytes,
            overflowBytes: space.overflowBytes,
          });
          return false;
        }
      }
      const existingSize =
        deviceFilesRef.current.find((f) => f.name.toUpperCase() === safeName.toUpperCase())
          ?.size ?? 0;
      const reservedDelta = Math.max(0, binary.length - existingSize);
      const binaryCopy = binary.slice();
      return enqueueHidTask(
        taskLabel,
        async () => {
          const controller = new AbortController();
          abortRef.current = controller;
          let refreshedFiles: DeviceFileEntry[] = [];
          await savePendingOperation({
            kind: "upload",
            label: `写入键盘闪存 · ${safeName}`,
            fileName: safeName,
            totalBytes: binaryCopy.length,
            binary: binaryCopy,
            startedAt: Date.now(),
          }).catch(() => {});

          try {
            await hidClient.uploadFile(safeName, binaryCopy, {
              refreshDisplay: true,
              onProgress: (p) => {
                setTransfer(p);
                recordMeasuredSpeed(p.bytesPerSec);
              },
              signal: controller.signal,
            });

            const dotIdx = safeName.lastIndexOf(".");
            const uploadedEntry: DeviceFileEntry = {
              index: deviceFilesRef.current.length,
              name: safeName,
              size: binaryCopy.length,
              ext: dotIdx !== -1 ? safeName.slice(dotIdx + 1).toUpperCase() : "CRS",
              isSystem: false,
            };
            await cacheDeviceBytes(uploadedEntry, binaryCopy, true).catch(() => {});

            toast.success(`写入成功：${safeName}`, {
              description:
                successDesc || "AMK 固件需重新插拔 USB（或键盘切屏）后生效，已开启自动连回",
            });
            refreshedFiles = await refreshDeviceFiles(true);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (msg === "ABORTED") {
              toast.warning("已安全中止写入并关闭闪存通道");
            } else {
              toast.error("写入失败", { description: msg });
            }
          } finally {
            await clearPendingOperation().catch(() => {});
            abortRef.current = null;
            setTransfer(null);
          }

          if (refreshedFiles.length > 0 && taskQueueRef.current.length === 0) {
            await scanDeviceCovers(refreshedFiles, true);
          }
        },
        `upload:${safeName}`,
        reservedDelta,
      );
    },
    [
      cacheDeviceBytes,
      enqueueHidTask,
      evaluateFlashSpace,
      recordMeasuredSpeed,
      refreshDeviceFiles,
      scanDeviceCovers,
    ],
  );

  /**
   * Atomic delete-selected-old-files -> upload-new-file inside FIFO HID queue
   * triggered when the user picks old flash files to replace on space overflow.
   */
  const handleConfirmDeleteAndUpload = useCallback(
    (pending: PendingFlashOverflowUpload, filesToDelete: DeviceFileEntry[]) => {
      setPendingOverflowUpload(null);
      const binaryCopy = pending.binary.slice();
      const freedBytes = filesToDelete.reduce((sum, f) => sum + f.size, 0);
      const netReserved = binaryCopy.length - freedBytes;

      enqueueHidTask(
        `替换写入 · ${pending.safeName}`,
        async () => {
          const controller = new AbortController();
          abortRef.current = controller;
          let refreshedFiles: DeviceFileEntry[] = [];

          try {
            for (let i = 0; i < filesToDelete.length; i++) {
              const target = resolveLatestDeviceFile(filesToDelete[i]);
              setTransfer({
                phase: "opening",
                direction: "upload",
                fileName: target.name,
                transferredBytes: 0,
                totalBytes: binaryCopy.length,
                percent: 0,
                bytesPerSec: 0,
                etaSeconds: 0,
                retries: 0,
                message: `正在清理旧文件 (${i + 1}/${filesToDelete.length}) · ${target.name}...`,
              });
              await hidClient.deleteFile(target.index);
              const oldKey = makeDevicePreviewKey(target.name, target.size);
              await deleteDevicePreview(oldKey).catch(() => {});
              setDevicePreviews((prev) => {
                const next = { ...prev };
                delete next[oldKey];
                return next;
              });
              // Refresh live indices after each delete so remaining file indices never drift
              await refreshDeviceFiles(true);
            }

            await savePendingOperation({
              kind: "upload",
              label: `写入键盘闪存 · ${pending.safeName}`,
              fileName: pending.safeName,
              totalBytes: binaryCopy.length,
              binary: binaryCopy,
              startedAt: Date.now(),
            }).catch(() => {});

            await hidClient.uploadFile(pending.safeName, binaryCopy, {
              refreshDisplay: true,
              onProgress: (p) => {
                setTransfer(p);
                recordMeasuredSpeed(p.bytesPerSec);
              },
              signal: controller.signal,
            });

            const dotIdx = pending.safeName.lastIndexOf(".");
            const uploadedEntry: DeviceFileEntry = {
              index: deviceFilesRef.current.length,
              name: pending.safeName,
              size: binaryCopy.length,
              ext: dotIdx !== -1 ? pending.safeName.slice(dotIdx + 1).toUpperCase() : "CRS",
              isSystem: false,
            };
            await cacheDeviceBytes(uploadedEntry, binaryCopy, true).catch(() => {});

            toast.success(`替换写入成功：${pending.safeName}`, {
              description: `已清理 ${filesToDelete.length} 个旧文件（释放 ${formatBytes(freedBytes)}）并写入新动画`,
            });
            refreshedFiles = await refreshDeviceFiles(true);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (msg === "ABORTED") {
              toast.warning("已安全中止替换写入");
            } else {
              toast.error("替换写入失败", { description: msg });
            }
            await refreshDeviceFiles(true);
          } finally {
            await clearPendingOperation().catch(() => {});
            abortRef.current = null;
            setTransfer(null);
          }

          if (refreshedFiles.length > 0 && taskQueueRef.current.length === 0) {
            await scanDeviceCovers(refreshedFiles, true);
          }
        },
        `upload:${pending.safeName}`,
        netReserved,
      );
    },
    [
      cacheDeviceBytes,
      enqueueHidTask,
      recordMeasuredSpeed,
      refreshDeviceFiles,
      resolveLatestDeviceFile,
      scanDeviceCovers,
    ],
  );

  const handleForceOverflowUpload = useCallback(
    (pending: PendingFlashOverflowUpload) => {
      setPendingOverflowUpload(null);
      enqueueDirectBinaryUpload(
        pending.safeName,
        pending.binary,
        pending.taskLabel,
        pending.successDesc,
        true,
      );
    },
    [enqueueDirectBinaryUpload],
  );

  const archiveOptimizedVariant = useCallback(
    async (opts: {
      binary: Uint8Array;
      frames: DecodedFrame[];
      width: number;
      height: number;
      groupId: string;
      groupName: string;
      meta: LibraryOptimizeMeta;
    }) => {
      const thumb = opts.frames[0] ? generateThumbnail(opts.frames[0].imageData) : "";
      const summary = formatOptimizeSummary(opts.meta, opts.frames.length);
      const variantName = `${opts.groupName}_${opts.meta.presetLabel}.crs`;
      await archiveItemWithHashDedup({
        name: variantName,
        timestamp: Date.now(),
        size: opts.binary.length,
        type: "amk_bin",
        originalW: opts.width,
        originalH: opts.height,
        frameCount: opts.frames.length,
        thumbnail: thumb,
        originalBuffer: opts.binary.slice(),
        isPreset: false,
        isVariant: true,
        groupId: opts.groupId,
        groupName: opts.groupName,
        optimizeSummary: summary,
        optimizeMeta: opts.meta,
      });
    },
    [archiveItemWithHashDedup],
  );

  /**
   * Direct upload from Local Library WITHOUT any compression/optimization:
   * - If already a hardware-matching `.CRS` binary (and no blueprint override), uploads raw bytes 1:1.
   * - Otherwise encodes all original frames at native timing to `.CRS` without dropping/merging frames.
   */
  const handleDirectUploadLibraryItem = async (item: LibraryItem) => {
    if (!hidClient.isConnected) {
      const ok = await handleConnect(false);
      if (!ok) return;
    }

    const bytes =
      item.originalBuffer instanceof Uint8Array
        ? item.originalBuffer
        : new Uint8Array(item.originalBuffer);
    const targetFileName = resolveLibraryTargetFileName(item);

    // Zero-loss fast path: already an AMK `.CRS` matching current screen resolution with no blueprint override
    if (!item.blueprint && (item.type === "amk_bin" || /\.(crs|anim|bin)$/i.test(item.name))) {
      try {
        const parsed = parseAmkBinary(bytes);
        if (parsed.width === screenSpec.width && parsed.height === screenSpec.height) {
          const desc = `原样直传 ${parsed.frames.length}F · ${formatBytes(bytes.length)}（未二次压缩）`;
          const wasBusy = queueRunningRef.current || hidClient.isBusy;
          const enqueued = enqueueDirectBinaryUpload(
            targetFileName,
            bytes,
            `直传写入 · ${targetFileName}`,
            desc,
          );
          if (enqueued && !wasBusy) {
            toast.info(`开始原样写入 ${targetFileName}`, { description: desc });
          }
          return;
        }
      } catch {
        // Fall through to full decode & pack
      }
    }

    const loadingToastId = toast.loading(`正在准备原样直传：${item.name}...`);
    try {
      const prepared = await prepareLibraryItemForHardware(item);
      const rawFrames = prepared.frames.slice(0, 255).map((f) => ({
        delay: Math.max(20, Math.round((f.delay || 100) / Math.max(0.1, prepared.speed))),
        data: encodeRgb565BE(
          f.imageData.data,
          screenSpec.width,
          screenSpec.height,
          prepared.dither,
        ),
      }));
      const binary = packAmkBinary(rawFrames, screenSpec.width, screenSpec.height, screenSpec.magic);
      toast.dismiss(loadingToastId);

      const desc = `原样直传 ${rawFrames.length}F · ${formatBytes(binary.length)}（未优化）`;
      const wasBusy = queueRunningRef.current || hidClient.isBusy;
      const enqueued = enqueueDirectBinaryUpload(
        prepared.targetFileName,
        binary,
        `直传写入 · ${prepared.targetFileName}`,
        desc,
      );
      if (enqueued && !wasBusy) {
        toast.info(`开始原样写入 ${prepared.targetFileName}`, { description: desc });
      }
    } catch (err) {
      toast.dismiss(loadingToastId);
      toast.error("直接上传失败", {
        description: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const handleQuickOptimizeUploadLibraryItem = async (item: LibraryItem) => {
    if (!hidClient.isConnected) {
      const ok = await handleConnect(false);
      if (!ok) return;
    }

    const loadingToastId = toast.loading(`正在智能优化：${item.name}...`);
    try {
      const prepared = await prepareLibraryItemForHardware(item);
      const total = prepared.frames.length;
      const isShort = total <= 12;
      const simThreshold = total > 1 ? (isShort ? 3.0 : 2.5) : 0;
      const targetFps = total > 12 ? 12 : 0;
      const maxFrames = total > 12 ? Math.max(6, Math.round(total * 0.5)) : total;
      const optimized = optimizeAmkFrames(
        prepared.frames,
        screenSpec.width,
        screenSpec.height,
        screenSpec.magic,
        prepared.unoptimizedBytes,
        {
          similarityThreshold: simThreshold,
          targetFps,
          maxFrames,
          autoLoopTrim: true,
          trimStart: 0,
          trimEnd: Math.max(0, total - 1),
          speed: prepared.speed,
          dither: prepared.dither,
        },
        measuredSpeedBpsRef.current,
      );

      toast.dismiss(loadingToastId);
      const groupId = item.groupId || item.id;
      const groupName = item.groupName || cleanGroupStem(item.name);
      const meta: LibraryOptimizeMeta = {
        presetLabel: isShort ? "丝滑 VFR" : "均衡",
        similarityThreshold: simThreshold,
        targetFps,
        maxFrames: optimized.outputFrameCount,
        savedPercent: optimized.savedPercent,
      };
      await archiveOptimizedVariant({
        binary: optimized.binary,
        frames: optimized.frames,
        width: screenSpec.width,
        height: screenSpec.height,
        groupId,
        groupName,
        meta,
      }).catch(() => {});

      const savedDesc =
        optimized.savedPercent > 0
          ? `已自动优化 ${total}F → ${optimized.outputFrameCount}F（${formatBytes(optimized.optimizedBytes)}，省 ${optimized.savedPercent}%）并归档至原图分组`
          : `${optimized.outputFrameCount}F · ${formatBytes(optimized.optimizedBytes)}`;

      const wasBusy = queueRunningRef.current || hidClient.isBusy;
      const enqueued = enqueueDirectBinaryUpload(
        prepared.targetFileName,
        optimized.binary,
        `优化写入 · ${prepared.targetFileName}`,
        savedDesc,
      );
      if (enqueued && !wasBusy) {
        toast.info(`开始写入 ${prepared.targetFileName}`, { description: savedDesc });
      }
    } catch (err) {
      toast.dismiss(loadingToastId);
      toast.error("优化上传失败", {
        description: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const handlePreviewOptimizeLibraryItem = async (item: LibraryItem) => {
    const loadingToastId = toast.loading(`正在解析素材：${item.name}...`);
    try {
      const prepared = await prepareLibraryItemForHardware(item);
      toast.dismiss(loadingToastId);
      setOptimizerTarget({
        mode: "upload",
        sourceLabel: item.name,
        sourceGroupId: item.groupId || item.id,
        sourceGroupName: item.groupName || cleanGroupStem(item.name),
        file: {
          index: -1,
          name: prepared.targetFileName,
          size: prepared.unoptimizedBytes,
          ext: "CRS",
          isSystem: false,
        },
        width: screenSpec.width,
        height: screenSpec.height,
        magic: screenSpec.magic,
        frames: prepared.frames,
      });
    } catch (err) {
      toast.dismiss(loadingToastId);
      toast.error("打开优化预览失败", {
        description: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const handleSaveOptimizedOnly = async (
    file: DeviceFileEntry,
    optimizedBinary: Uint8Array,
    optimizedFrames: DecodedFrame[],
    optimizeMeta?: LibraryOptimizeMeta,
  ) => {
    const currentTarget = optimizerTarget;
    setOptimizerTarget(null);

    const resolvedGroupId =
      currentTarget?.sourceGroupId || `flash_${cleanGroupStem(file.name).toUpperCase()}`;
    const resolvedGroupName =
      currentTarget?.sourceGroupName || cleanGroupStem(file.name);
    const resolvedWidth = currentTarget?.width ?? screenSpec.width;
    const resolvedHeight = currentTarget?.height ?? screenSpec.height;
    const savedPct = Math.max(
      0,
      Math.round((1 - optimizedBinary.length / Math.max(1, file.size)) * 100),
    );
    const meta: LibraryOptimizeMeta = optimizeMeta
      ? { ...optimizeMeta, savedPercent: savedPct }
      : {
          presetLabel: "智能优化",
          maxFrames: optimizedFrames.length,
          savedPercent: savedPct,
        };

    try {
      await archiveOptimizedVariant({
        binary: optimizedBinary,
        frames: optimizedFrames,
        width: resolvedWidth,
        height: resolvedHeight,
        groupId: resolvedGroupId,
        groupName: resolvedGroupName,
        meta,
      });
      toast.success(`已仅保存至本地收藏库`, {
        description: `${meta.presetLabel} · ${optimizedFrames.length}F · ${formatBytes(optimizedBinary.length)}${savedPct > 0 ? `（省 ${savedPct}%）` : ""}，已归入「${resolvedGroupName}」分组`,
      });
    } catch (err) {
      toast.error("保存至本地库失败", {
        description: err instanceof Error ? err.message : String(err),
      });
    }
  };

  /**
   * Safe in-place replacement or direct optimized upload on keyboard flash (queued cleanly if HID is busy):
   */
  const handleConfirmReplaceOptimized = async (
    file: DeviceFileEntry,
    optimizedBinary: Uint8Array,
    optimizedFrames: DecodedFrame[],
    optimizeMeta?: LibraryOptimizeMeta,
  ) => {
    const currentTarget = optimizerTarget;
    const isUploadMode = currentTarget?.mode === "upload";
    setOptimizerTarget(null);

    const resolvedGroupId =
      currentTarget?.sourceGroupId || `flash_${cleanGroupStem(file.name).toUpperCase()}`;
    const resolvedGroupName =
      currentTarget?.sourceGroupName || cleanGroupStem(file.name);
    const resolvedWidth = currentTarget?.width ?? screenSpec.width;
    const resolvedHeight = currentTarget?.height ?? screenSpec.height;

    const persistVariantToLibrary = async (savedPct: number) => {
      const meta: LibraryOptimizeMeta = optimizeMeta
        ? { ...optimizeMeta, savedPercent: savedPct }
        : {
            presetLabel: "智能优化",
            maxFrames: optimizedFrames.length,
            savedPercent: savedPct,
          };
      await archiveOptimizedVariant({
        binary: optimizedBinary,
        frames: optimizedFrames,
        width: resolvedWidth,
        height: resolvedHeight,
        groupId: resolvedGroupId,
        groupName: resolvedGroupName,
        meta,
      }).catch(() => {});
    };

    if (isUploadMode) {
      if (!hidClient.isConnected) {
        const ok = await handleConnect(false);
        if (!ok) return;
      }
      const savedPct = Math.max(
        0,
        Math.round((1 - optimizedBinary.length / Math.max(1, file.size)) * 100),
      );
      await persistVariantToLibrary(savedPct);
      enqueueDirectBinaryUpload(
        file.name,
        optimizedBinary,
        `优化写入 · ${file.name}`,
        `已优化至 ${optimizedFrames.length} 帧（${formatBytes(optimizedBinary.length)}${savedPct > 0 ? `，省 ${savedPct}%` : ""}）并标记参数归档至本地库`,
      );
      return;
    }

    const latestBeforeReplace = resolveLatestDeviceFile(file);
    const replaceSpace = evaluateFlashSpace(
      latestBeforeReplace.name,
      optimizedBinary.length,
      latestBeforeReplace.size,
    );
    if (!replaceSpace.ok) {
      setPendingOverflowUpload({
        safeName: latestBeforeReplace.name,
        binary: optimizedBinary.slice(),
        taskLabel: `优化替换 · ${latestBeforeReplace.name}`,
        requiredBytes: optimizedBinary.length,
        availableBytes: replaceSpace.availableBytes,
        overflowBytes: replaceSpace.overflowBytes,
      });
      return;
    }

    const replaceSavedPct = Math.max(
      0,
      Math.round((1 - optimizedBinary.length / Math.max(1, latestBeforeReplace.size)) * 100),
    );
    await persistVariantToLibrary(replaceSavedPct);

    const binaryCopy = optimizedBinary.slice();
    const replaceDelta = binaryCopy.length - latestBeforeReplace.size;
    enqueueHidTask(
      `优化替换 · ${file.name}`,
      async () => {
        const latest = resolveLatestDeviceFile(file);
        const controller = new AbortController();
        abortRef.current = controller;
        const oldKey = makeDevicePreviewKey(latest.name, latest.size);

        try {
          setTransfer({
            phase: "opening",
            direction: "upload",
            fileName: latest.name,
            transferredBytes: 0,
            totalBytes: binaryCopy.length,
            percent: 0,
            bytesPerSec: 0,
            etaSeconds: 0,
            retries: 0,
            message: `正在清理旧文件 ${latest.name}...`,
          });
          await savePendingOperation({
            kind: "replace_optimize",
            label: `优化替换写入键盘闪存 · ${latest.name}`,
            fileName: latest.name,
            totalBytes: binaryCopy.length,
            binary: binaryCopy,
            startedAt: Date.now(),
          }).catch(() => {});

          await hidClient.deleteFile(latest.index);
          await deleteDevicePreview(oldKey).catch(() => {});
          setDevicePreviews((prev) => {
            const next = { ...prev };
            delete next[oldKey];
            return next;
          });

          await hidClient.uploadFile(latest.name, binaryCopy, {
            refreshDisplay: true,
            onProgress: (p) => {
              setTransfer({ ...p, message: `正在写入优化版 ${latest.name}...` });
              recordMeasuredSpeed(p.bytesPerSec);
            },
            signal: controller.signal,
          });

          const updatedFile: DeviceFileEntry = {
            ...latest,
            size: binaryCopy.length,
          };
          await cacheDeviceBytes(updatedFile, binaryCopy, true);
          const savedPct = Math.max(
            0,
            Math.round((1 - binaryCopy.length / Math.max(1, latest.size)) * 100),
          );
          toast.success(`替换写入成功：${latest.name}`, {
            description: `已优化至 ${optimizedFrames.length} 帧（体积减少 ${savedPct}%）`,
          });
          await refreshDeviceFiles(true);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg === "ABORTED") {
            toast.warning("已中止写入（旧文件已删除，可重新写入）");
          } else {
            toast.error("替换写入失败", { description: msg });
          }
          await refreshDeviceFiles(true);
        } finally {
          await clearPendingOperation().catch(() => {});
          abortRef.current = null;
          setTransfer(null);
        }
      },
      `replace:${file.name}`,
      replaceDelta,
    );
  };

  const handleDeleteDeviceFile = async (file: DeviceFileEntry) => {
    enqueueHidTask(
      `删除闪存 · ${file.name}`,
      async () => {
        const latest = resolveLatestDeviceFile(file);
        try {
          await hidClient.deleteFile(latest.index);
          const key = makeDevicePreviewKey(latest.name, latest.size);
          setDevicePreviews((prev) => {
            const next = { ...prev };
            delete next[key];
            return next;
          });
          await deleteDevicePreview(key).catch(() => {});
          toast.success(`已删除 ${latest.name}`);
          await refreshDeviceFiles(true);
        } catch (err) {
          toast.error("删除失败", {
            description: err instanceof Error ? err.message : String(err),
          });
        }
      },
      `delete:${file.name}`,
      -file.size,
    );
  };

  const handleUploadOrConnect = async () => {
    if (!connected) {
      const ok = await handleConnect(false);
      if (!ok) throw new Error("未选择设备");
    }
    if (!activeCompiled) throw new Error("无待写入动画");

    const safeName = sanitizeDosFileName(targetFileName);
    setTargetFileName(safeName);
    const binarySnapshot = activeCompiled.binary.slice();

    const uploadSpace = evaluateFlashSpace(safeName, binarySnapshot.length);
    if (!uploadSpace.ok) {
      setPendingOverflowUpload({
        safeName,
        binary: binarySnapshot,
        taskLabel: `写入键盘 · ${safeName}`,
        requiredBytes: binarySnapshot.length,
        availableBytes: uploadSpace.availableBytes,
        overflowBytes: uploadSpace.overflowBytes,
      });
      return;
    }

    const existingSize =
      deviceFilesRef.current.find((f) => f.name.toUpperCase() === safeName.toUpperCase())?.size ??
      0;
    const uploadReservedDelta = Math.max(0, binarySnapshot.length - existingSize);

    const executeUpload = async () => {
      const controller = new AbortController();
      abortRef.current = controller;
      let refreshedFiles: DeviceFileEntry[] = [];
      await savePendingOperation({
        kind: "upload",
        label: `写入键盘闪存 · ${safeName}`,
        fileName: safeName,
        totalBytes: binarySnapshot.length,
        binary: binarySnapshot,
        startedAt: Date.now(),
      }).catch(() => {});
      try {
        await hidClient.uploadFile(safeName, binarySnapshot, {
          refreshDisplay: true,
          onProgress: (p) => {
            setTransfer(p);
            recordMeasuredSpeed(p.bytesPerSec);
          },
          signal: controller.signal,
        });

        const dotIdx = safeName.lastIndexOf(".");
        const uploadedEntry: DeviceFileEntry = {
          index: deviceFilesRef.current.length,
          name: safeName,
          size: binarySnapshot.length,
          ext: dotIdx !== -1 ? safeName.slice(dotIdx + 1).toUpperCase() : "CRS",
          isSystem: false,
        };
        await cacheDeviceBytes(uploadedEntry, binarySnapshot, true).catch(() => {});

        toast.success(`写入成功：${safeName}`, {
          description: "AMK 固件需重新插拔 USB（或键盘切屏）后生效，已开启自动连回",
        });
        refreshedFiles = await refreshDeviceFiles(true);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg === "ABORTED") {
          toast.warning("已安全中止写入并关闭闪存通道");
        } else {
          toast.error("写入失败", { description: msg });
        }
        throw err;
      } finally {
        await clearPendingOperation().catch(() => {});
        abortRef.current = null;
        setTransfer(null);
      }

      if (refreshedFiles.length > 0 && taskQueueRef.current.length === 0) {
        await scanDeviceCovers(refreshedFiles, true);
      }
    };

    // If another HID task is currently running, queue cleanly and return immediately
    if (queueRunningRef.current || hidClient.isBusy) {
      enqueueHidTask(
        `写入键盘 · ${safeName}`,
        executeUpload,
        `upload:${safeName}`,
        uploadReservedDelta,
      );
      return;
    }

    // Otherwise execute directly inside queue so subsequent clicks queue right behind it
    await new Promise<void>((resolve, reject) => {
      const added = enqueueHidTask(
        `写入键盘 · ${safeName}`,
        async () => {
          try {
            await executeUpload();
            resolve();
          } catch (err) {
            reject(err);
          }
        },
        `upload:${safeName}`,
        uploadReservedDelta,
      );
      if (!added) resolve();
    });
  };

  const handleDismissPendingOperation = async () => {
    pendingRecoveryOpRef.current = null;
    setPendingRecoveryOp(null);
    await clearPendingOperation().catch(() => {});
  };

  const handleResumePendingOperation = async (op: PendingOperationRecord) => {
    pendingRecoveryOpRef.current = null;
    setPendingRecoveryOp(null);

    if (!hidClient.isConnected) {
      const ok = await handleConnect(false);
      if (!ok) {
        // Keep recovery record if user cancelled device picker so they can try again
        pendingRecoveryOpRef.current = op;
        setPendingRecoveryOp(op);
        return;
      }
    }

    const latestFiles = await refreshDeviceFiles(true);

    if ((op.kind === "upload" || op.kind === "replace_optimize") && op.binary && op.fileName) {
      const safeName = sanitizeDosFileName(op.fileName);
      const controller = new AbortController();
      abortRef.current = controller;
      try {
        // If a partial/stale file with the same name exists on flash, delete it cleanly before re-writing
        const stale = latestFiles.find((f) => f.name.toUpperCase() === safeName.toUpperCase());
        if (stale) {
          await hidClient.deleteFile(stale.index).catch(() => {});
        }
        await hidClient.uploadFile(safeName, op.binary, {
          refreshDisplay: true,
          onProgress: (p) => {
            setTransfer({ ...p, message: `正在恢复写入 ${safeName}...` });
            recordMeasuredSpeed(p.bytesPerSec);
          },
          signal: controller.signal,
        });
        const dotIdx = safeName.lastIndexOf(".");
        await cacheDeviceBytes(
          {
            index: latestFiles.length,
            name: safeName,
            size: op.binary.length,
            ext: dotIdx !== -1 ? safeName.slice(dotIdx + 1).toUpperCase() : "CRS",
            isSystem: false,
          },
          op.binary,
          true,
        ).catch(() => {});
        toast.success(`已成功恢复并写入：${safeName}`);
        await refreshDeviceFiles(true);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg === "ABORTED") toast.warning("已中止恢复写入");
        else toast.error("恢复写入失败", { description: msg });
      } finally {
        await clearPendingOperation().catch(() => {});
        abortRef.current = null;
        setTransfer(null);
      }
      return;
    }

    await clearPendingOperation().catch(() => {});
    setActiveView("vault");
    if (op.kind === "scan_covers") {
      enqueueHidTask("恢复扫描闪存封面", () => scanDeviceCovers(latestFiles, false), "scan_covers");
    } else if (op.kind === "load_all_anims") {
      enqueueHidTask(
        "恢复加载全部动图",
        () => runLoadAllDeviceAnimations(latestFiles),
        "load_all_anims",
      );
    } else if (op.kind === "sync_library") {
      enqueueHidTask(
        "恢复同步到本地库",
        () => runSyncAllDeviceToLibrary(latestFiles),
        "sync_library",
      );
    }
  };

  const handleExportCrs = () => {
    if (!activeCompiled) return;
    const safeName = sanitizeDosFileName(targetFileName);
    triggerDownload(activeCompiled.binary, safeName);
    toast.success(`已导出 ${safeName}`);
  };

  const handleExportGif = () => {
    if (!activeCompiled || activeCompiled.previewFrames.length === 0) return;
    try {
      const gifBytes = exportFramesToGif(activeCompiled.previewFrames);
      const base = (sourceName || "matrix_anim").replace(/\.[^.]+$/, "");
      triggerDownload(gifBytes, `${base}_${screenSpec.width}x${screenSpec.height}.gif`, "image/gif");
      toast.success("已转换并导出标准 GIF 动图");
    } catch (err) {
      toast.error("导出 GIF 失败", {
        description: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const handleSavePresetToLibrary = async () => {
    if (
      !sourceRawBuffer ||
      !activeCompiled ||
      activeCompiled.previewFrames.length === 0 ||
      !sourceSize
    ) {
      return;
    }
    try {
      const thumb = generateThumbnail(activeCompiled.previewFrames[0].imageData);
      const cleanBase = cleanGroupStem(sourceName || "未命名动画");
      const presetMeta: LibraryOptimizeMeta = {
        presetLabel: "已调参",
        similarityThreshold: settings.deduplicateFrames ? settings.similarityThreshold : 0,
        targetFps: settings.targetFps,
        maxFrames: activeCompiled.stats.outputFrameCount,
        trimStart: settings.trimStart > 0 ? settings.trimStart : undefined,
        trimEnd:
          settings.trimEnd > 0 && settings.trimEnd < sourceFrames.length - 1
            ? settings.trimEnd
            : undefined,
      };
      const groupId = sourceGroupRef.current?.groupId || `stem_${cleanBase.toLowerCase()}`;
      const groupName = sourceGroupRef.current?.groupName || cleanBase;
      const item: LibraryItem = {
        id: `preset_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        name: `${cleanBase}_已调参`,
        timestamp: Date.now(),
        size: sourceRawBuffer.length,
        type: sourceMediaType,
        originalW: sourceSize.width,
        originalH: sourceSize.height,
        frameCount: activeCompiled.stats.outputFrameCount,
        thumbnail: thumb,
        originalBuffer: sourceRawBuffer,
        isPreset: true,
        isVariant: true,
        groupId,
        groupName,
        optimizeSummary: formatOptimizeSummary(presetMeta, activeCompiled.stats.outputFrameCount),
        optimizeMeta: presetMeta,
        blueprint: {
          cropX: settings.cropX,
          cropY: settings.cropY,
          cropScale: settings.cropScale,
          cropScaleY: settings.cropScaleY,
          rotation: settings.rotation,
          animSpeed: settings.speed,
          animBrightness: settings.brightness,
          animContrast: settings.contrast,
          animInverted: settings.invert,
          fitMode: settings.fitMode,
          targetFps: settings.targetFps,
          deduplicateFrames: settings.deduplicateFrames,
          similarityThreshold: settings.similarityThreshold,
          autoLoopTrim: settings.autoLoopTrim,
          maxFrames: settings.maxFrames,
          dither: settings.dither,
          pixelated: settings.pixelated,
          bgColor: settings.bgColor,
        },
      };
      await putLibraryItem(item);
      setLibraryItems((prev) => [item, ...prev]);
      toast.success("已收藏到本地素材库");
    } catch (err) {
      toast.error("保存失败", {
        description: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const handleRenameLibraryItem = async (id: string, newName: string) => {
    const existing = libraryItems.find((i) => i.id === id);
    if (!existing) return;
    const updated = { ...existing, name: newName };
    await putLibraryItem(updated);
    setLibraryItems((prev) => prev.map((i) => (i.id === id ? updated : i)));
    toast.success("已重命名");
  };

  const handleDeleteLibraryItem = async (id: string) => {
    const removed = libraryItems.find((i) => i.id === id);
    await deleteLibraryItem(id);
    setLibraryItems((prev) => {
      const next = prev.filter((i) => i.id !== id);
      if (removed?.contentHash) {
        const stillExists = next.find((i) => i.contentHash === removed.contentHash);
        if (stillExists) libraryHashMapRef.current.set(removed.contentHash, stillExists.name);
        else libraryHashMapRef.current.delete(removed.contentHash);
      }
      return next;
    });
    toast.info("已移除本地收藏");
  };

  const handleExportLibraryItem = (item: LibraryItem) => {
    const bytes = packMxaArchive([item]);
    const clean = item.name.split(".")[0].replace(/[^a-zA-Z0-9_\u4e00-\u9fa5]/g, "") || "Anim";
    triggerDownload(bytes, `${clean}.mxa`);
    toast.success(`已导出 ${clean}.mxa`);
  };

  const handleExportAllLibrary = () => {
    if (libraryItems.length === 0) return;
    const bytes = packMxaArchive(libraryItems);
    triggerDownload(bytes, "Matrix_Library.mxal");
    toast.success(`已导出全部 ${libraryItems.length} 个素材 (.mxal)`);
  };

  const handleFindStudioGoldenLoop = useCallback(async () => {
    const total = sourceFrames.length;
    if (total < 8) {
      toast.info("当前素材帧数较少，无需截取短循环");
      return;
    }
    const minLen = Math.max(6, Math.min(10, Math.round(total * 0.2)));
    const maxLen = Math.max(minLen + 2, Math.min(22, Math.round(total * 0.5)));
    const found = await optimizerWorker.findGoldenLoop("studio", minLen, maxLen);
    if (!found) {
      toast.info("请稍候，画面正在完成初始化渲染");
      return;
    }
    const keptLen = found.end - found.start + 1;
    setSettings((s) => ({
      ...s,
      trimStart: found.start,
      trimEnd: found.end,
      targetFps: 0,
      autoLoopTrim: false,
      deduplicateFrames: true,
      similarityThreshold: 1.5,
      maxFrames: 255,
    }));
    toast.success(`已定位黄金无缝短循环：#${found.start + 1}–#${found.end + 1}`, {
      description: `保留 ${keptLen} 帧原速高帧率（首尾衔接误差 ${found.seamDiff.toFixed(1)}%），可在底部时间轴微调`,
    });
  }, [sourceFrames.length]);

  const handleApplyFitMode = (mode: FitMode) => {
    if (!sourceSize) {
      setSettings((s) => ({ ...s, fitMode: mode }));
      return;
    }
    if (mode === "stretch") {
      setSettings((s) => ({
        ...s,
        fitMode: "stretch",
        cropX: 0,
        cropY: 0,
        cropScaleY: undefined,
        rotation: 0,
      }));
    } else {
      const nextScale = computeFitScale(sourceSize.width, sourceSize.height, screenSpec, mode);
      setSettings((s) => ({
        ...s,
        fitMode: mode,
        cropX: 0,
        cropY: 0,
        cropScale: nextScale,
        cropScaleY: undefined,
        rotation: 0,
      }));
    }
  };

  const handleResetTransform = () => {
    if (!sourceSize) return;
    const autoScale = computeFitScale(sourceSize.width, sourceSize.height, screenSpec, "cover");
    setSettings((s) => ({
      ...DEFAULT_EDIT_SETTINGS,
      cropScale: autoScale,
      trimStart: 0,
      trimEnd: Math.max(0, sourceFrames.length - 1),
      targetFps: s.targetFps,
      deduplicateFrames: s.deduplicateFrames,
    }));
  };

  const handleChangeSpec = (nextSpec: ScreenSpec) => {
    setScreenSpec(nextSpec);
    if (sourceSize && settings.fitMode !== "stretch") {
      const nextScale = computeFitScale(
        sourceSize.width,
        sourceSize.height,
        nextSpec,
        settings.fitMode,
      );
      setSettings((s) => ({
        ...s,
        cropX: 0,
        cropY: 0,
        cropScale: nextScale,
        cropScaleY: undefined,
        rotation: 0,
      }));
    }
  };

  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        return;
      }

      const dt = e.clipboardData;
      if (!dt) return;

      const files: File[] = [];
      const pad2 = (n: number) => String(n).padStart(2, "0");
      const now = new Date();
      const stamp = `${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}`;

      const normalizePastedFile = (file: File, idx: number): File => {
        const lower = file.name.toLowerCase();
        if (!file.name || lower === "image.png" || lower === "image.jpg" || lower === "image.webp") {
          const ext =
            file.type === "image/gif"
              ? "gif"
              : file.type === "image/jpeg"
                ? "jpg"
                : file.type === "image/webp"
                  ? "webp"
                  : file.type === "video/mp4"
                    ? "mp4"
                    : file.type === "video/webm"
                      ? "webm"
                      : "png";
          const suffix = idx > 0 ? `_${idx + 1}` : "";
          return new File([file], `剪贴板_${stamp}${suffix}.${ext}`, {
            type: file.type || "image/png",
            lastModified: Date.now(),
          });
        }
        return file;
      };

      if (dt.items && dt.items.length > 0) {
        for (let i = 0; i < dt.items.length; i++) {
          const item = dt.items[i];
          if (item.kind === "file") {
            const f = item.getAsFile();
            if (f) files.push(normalizePastedFile(f, files.length));
          }
        }
      } else if (dt.files && dt.files.length > 0) {
        for (let i = 0; i < dt.files.length; i++) {
          files.push(normalizePastedFile(dt.files[i], files.length));
        }
      }

      if (files.length === 0) return;
      e.preventDefault();
      void handleImportLocalFiles(files);
    };

    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [handleImportLocalFiles]);

  return (
    <div
      className="grid h-dvh w-screen grid-rows-[auto_minmax(0,1fr)] overflow-hidden bg-[#f5f5f7] text-neutral-950 transition-colors duration-300 dark:bg-[#0b0c10] dark:text-neutral-100"
      onDragOver={(e) => {
        e.preventDefault();
        if (!isDragOver) setIsDragOver(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
        setIsDragOver(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setIsDragOver(false);
        if (e.dataTransfer.files?.length) {
          void handleImportLocalFiles(e.dataTransfer.files);
        }
      }}
    >
      <FloatingHeader
        theme={theme}
        activeView={activeView}
        onChangeView={setActiveView}
        onToggleTheme={() => setTheme((t) => (t === "light" ? "dark" : "light"))}
        connected={connected}
        deviceName={deviceName}
        lastDeviceName={lastDeviceName}
        autoReconnect={autoReconnect}
        onToggleAutoReconnect={handleToggleAutoReconnect}
        deviceFileCount={deviceFiles.length}
        libraryCount={libraryItems.length}
        hasAuxDisplay={hasAuxDisplay}
        screenSpec={screenSpec}
        detectedSpec={detectedSpec}
        isBusy={isQueueBusy}
        transfer={transfer}
        activeTaskLabel={activeTask?.label ?? null}
        queuedTasks={queuedTasks}
        onConnect={async () => {
          await handleConnect();
        }}
        onDisconnect={handleDisconnect}
        onSyncTime={handleSyncTime}
        onChangeSpec={handleChangeSpec}
        onCancelTransfer={() => abortRef.current?.abort()}
        onCancelQueuedTask={handleCancelQueuedTask}
        onClearQueue={handleClearQueuedTasks}
      />

      {/* Seamless Apple Pro App Layout — zero nested cards, zero outer padding bloat */}
      <main className="flex min-h-0 overflow-hidden">
        {activeView === "studio" ? (
          <>
            <StudioStage
              theme={theme}
              connected={connected}
              sourceFrames={sourceFrames}
              previewFrames={activeCompiled?.previewFrames ?? EMPTY_FRAMES}
              sourceName={sourceName}
              sourceSize={sourceSize}
              screenSpec={screenSpec}
              settings={settings}
              stats={activeStats}
              decodingPercent={decodingPercent}
              isBusy={isTransferring}
              onUpdateSettings={(patch) => setSettings((s) => ({ ...s, ...patch }))}
              onFitCover={() => handleApplyFitMode("cover")}
              onFitContain={() => handleApplyFitMode("contain")}
              onResetTransform={handleResetTransform}
              onOpenFilePicker={() => hiddenFileInputRef.current?.click()}
              onOpenVault={() => setActiveView("vault")}
            />

            {sourceFrames.length > 0 && (
              <FloatingInspector
                theme={theme}
                connected={connected}
                hasMedia={sourceFrames.length > 0}
                isBusy={isQueueBusy}
                screenSpec={screenSpec}
                settings={settings}
                stats={activeStats}
                rawFrameCount={sourceFrames.length}
                targetFileName={targetFileName}
                uploadResetKey={uploadResetKey}
                flashCapacityBytes={flashCapacityBytes}
                remainingFlashBytes={remainingFlashBytes}
                onChangeFileName={setTargetFileName}
                onRegenerateFileName={() => setTargetFileName(generateAutoFileName("M"))}
                onUpdateSettings={(patch) => setSettings((s) => ({ ...s, ...patch }))}
                onApplyFitMode={handleApplyFitMode}
                onFindGoldenLoop={handleFindStudioGoldenLoop}
                onUploadOrConnect={handleUploadOrConnect}
                onExportCrs={handleExportCrs}
                onExportGif={handleExportGif}
                onSavePreset={handleSavePresetToLibrary}
              />
            )}
          </>
        ) : (
          <VaultView
            connected={connected}
            activeTab={vaultTab}
            onChangeTab={setVaultTab}
            deviceName={deviceName}
            isBusy={isQueueBusy}
            deviceFiles={deviceFiles}
            flashCapacityMb={flashCapacityMb}
            queuedFlashDeltaBytes={queuedFlashDeltaBytes}
            onChangeFlashCapacityMb={handleChangeFlashCapacityMb}
            devicePreviews={devicePreviews}
            loadingFiles={loadingFiles}
            batchStatus={batchStatus}
            libraryItems={libraryItems}
            onConnect={async () => {
              await handleConnect();
            }}
            onRefreshDeviceFiles={async () => {
              enqueueHidTask(
                "刷新闪存列表",
                async () => {
                  const files = await refreshDeviceFiles(false);
                  if (files.length > 0 && taskQueueRef.current.length === 0) {
                    await scanDeviceCovers(files, true);
                  }
                },
                "refresh_files",
              );
            }}
            onScanAllDeviceCovers={handleScanAllDeviceCovers}
            onLoadAllDeviceAnimations={handleLoadAllDeviceAnimations}
            onSyncAllDeviceToLibrary={handleSyncAllDeviceToLibrary}
            onArchiveSingleDeviceFile={handleArchiveSingleDeviceFile}
            onLoadSingleDeviceAnim={handleLoadSingleDeviceAnim}
            onOpenDeviceFileInStudio={handleOpenDeviceFileInStudio}
            onOptimizeDeviceFile={handleOptimizeDeviceFile}
            onDownloadDeviceFileRaw={handleDownloadDeviceFileRaw}
            onExportDeviceFileGif={handleExportDeviceFileGif}
            onDeleteDeviceFile={handleDeleteDeviceFile}
            onImportLocalFiles={handleImportLocalFiles}
            onSelectLibraryItem={handleSelectLibraryItem}
            onDirectUploadLibraryItem={handleDirectUploadLibraryItem}
            onQuickUploadLibraryItem={handleQuickOptimizeUploadLibraryItem}
            onOptimizeUploadLibraryItem={handlePreviewOptimizeLibraryItem}
            onRenameLibraryItem={handleRenameLibraryItem}
            onDeleteLibraryItem={handleDeleteLibraryItem}
            onExportLibraryItem={handleExportLibraryItem}
            onExportAllLibrary={handleExportAllLibrary}
          />
        )}
      </main>

      {/* Shared Hidden File Input */}
      <input
        ref={hiddenFileInputRef}
        type="file"
        multiple
        accept="image/gif,image/png,image/jpeg,image/webp,image/bmp,video/mp4,video/webm,.crs,.anim,.bin,.mxa,.mxal"
        className="hidden"
        onChange={(e) => {
          if (e.target.files?.length) {
            void handleImportLocalFiles(e.target.files);
            e.target.value = "";
          }
        }}
      />

      {/* Global Drag & Drop Overlay */}
      {isDragOver && (
        <div className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center bg-black/20 backdrop-blur-md">
          <div className="flex flex-col items-center rounded-3xl border border-black/10 bg-white/90 px-14 py-10 shadow-2xl dark:border-white/15 dark:bg-neutral-900/90">
            <FileUp className="h-10 w-10 text-blue-600 dark:text-blue-400" strokeWidth={1.75} />
            <p className="mt-3 text-sm font-semibold text-neutral-900 dark:text-white">
              松开即可载入创作台
            </p>
            <p className="mt-1 text-xs text-neutral-500 dark:text-neutral-400">
              GIF · MP4 / WebM · PNG / JPG · .CRS · .MXA / .MXAL
            </p>
          </div>
        </div>
      )}

      {/* Flash File Real-Time Before/After Optimizer Modal */}
      <FlashOptimizerModal
        theme={theme}
        target={optimizerTarget}
        measuredSpeedBps={measuredSpeedBps}
        isBusy={isQueueBusy}
        remainingFlashBytes={remainingFlashBytes}
        onClose={() => setOptimizerTarget(null)}
        onSaveOptimizedOnly={handleSaveOptimizedOnly}
        onConfirmReplace={handleConfirmReplaceOptimized}
      />

      {/* Flash Space Overflow — Pick Old Files to Delete & Continue Upload */}
      <FlashSpaceReplaceModal
        pending={pendingOverflowUpload}
        deviceFiles={deviceFiles}
        devicePreviews={devicePreviews}
        isBusy={isQueueBusy}
        onClose={() => setPendingOverflowUpload(null)}
        onConfirmDeleteAndUpload={handleConfirmDeleteAndUpload}
        onForceUpload={handleForceOverflowUpload}
      />

      {/* Interrupted Operation Recovery Dialog */}
      <GlassDialog
        alert
        open={pendingRecoveryOp !== null}
        onOpenChange={(open) => {
          if (!open && pendingRecoveryOpRef.current) {
            void handleDismissPendingOperation();
          }
        }}
      >
        <GlassDialogContent tint={0.94} className="w-[min(27rem,calc(100vw-2rem))] p-5">
          <GlassDialogTitle className="flex items-center gap-2 text-sm font-medium text-neutral-950 dark:text-white">
            <RotateCcw className="h-4 w-4 text-blue-600 dark:text-blue-400" />
            <span>检测到上次未完成的操作</span>
          </GlassDialogTitle>
          <GlassDialogDescription className="mt-2 space-y-1.5 text-xs font-normal leading-relaxed text-neutral-600 dark:text-neutral-300">
            <p className="font-medium text-neutral-900 dark:text-white">
              {pendingRecoveryOp?.label}
              {pendingRecoveryOp?.totalBytes
                ? `（${formatBytes(pendingRecoveryOp.totalBytes)}）`
                : ""}
            </p>
            <p>
              上次中断时间：
              {pendingRecoveryOp
                ? new Date(pendingRecoveryOp.startedAt).toLocaleString("zh-CN", {
                    hour12: false,
                  })
                : ""}
            </p>
            <p>
              {pendingRecoveryOp?.binary
                ? "待写入的 .CRS 数据已安全保留在本地，可一键重新连接并继续写入，避免键盘闪存残缺。"
                : "已完成的缓存进度已保留，恢复执行将自动跳过已完成项目并继续剩余任务。"}
            </p>
          </GlassDialogDescription>
          <GlassDialogFooter>
            <GlassDialogClose
              variant="quiet"
              onClick={() => void handleDismissPendingOperation()}
              className="!h-9 !text-xs !font-normal"
            >
              忽略并清除
            </GlassDialogClose>
            <GlassDialogClose
              variant="solid"
              onClick={() => {
                const op = pendingRecoveryOpRef.current;
                if (op) void handleResumePendingOperation(op);
              }}
              className="!h-9 !bg-blue-600 !text-xs !font-medium !text-white hover:!bg-blue-500"
            >
              立即恢复执行
            </GlassDialogClose>
          </GlassDialogFooter>
        </GlassDialogContent>
      </GlassDialog>

      {/* Official WebGL2 Liquid Glass Toaster */}
      <GlassToaster
        gather={false}
        title="通知"
        labels={{ less: "收起", clear: "清空" }}
      />
    </div>
  );
}

export default App;
