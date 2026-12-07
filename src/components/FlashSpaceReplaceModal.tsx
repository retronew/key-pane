import { Check, HardDrive, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import {
  GlassDialog,
  GlassDialogClose,
  GlassDialogContent,
  GlassDialogDescription,
  GlassDialogTitle,
} from "@/components/liquid-glass/glass-dialog";
import type { DevicePreviewRecord } from "@/components/VaultView";
import { formatBytes } from "@/lib/format";
import { makeDevicePreviewKey } from "@/lib/libraryDb";
import type { DeviceFileEntry } from "@/types/screen";

export interface PendingFlashOverflowUpload {
  safeName: string;
  binary: Uint8Array;
  taskLabel: string;
  successDesc?: string;
  requiredBytes: number;
  availableBytes: number;
  overflowBytes: number;
}

interface FlashSpaceReplaceModalProps {
  pending: PendingFlashOverflowUpload | null;
  deviceFiles: DeviceFileEntry[];
  devicePreviews: Record<string, DevicePreviewRecord>;
  isBusy: boolean;
  onClose: () => void;
  onConfirmDeleteAndUpload: (
    pending: PendingFlashOverflowUpload,
    filesToDelete: DeviceFileEntry[],
  ) => void;
  onForceUpload: (pending: PendingFlashOverflowUpload) => void;
}

function FlashSpaceReplaceBody({
  pending,
  deviceFiles,
  devicePreviews,
  isBusy,
  onConfirmDeleteAndUpload,
  onForceUpload,
}: Omit<FlashSpaceReplaceModalProps, "pending" | "onClose"> & {
  pending: PendingFlashOverflowUpload;
}) {
  const [selectedNames, setSelectedNames] = useState<string[]>([]);

  // Sort non-system deletable flash files largest-first so big space hogs are easiest to spot
  const candidates = useMemo(
    () =>
      deviceFiles
        .filter(
          (f) =>
            !f.isSystem &&
            f.name.toUpperCase() !== pending.safeName.toUpperCase(),
        )
        .sort((a, b) => b.size - a.size),
    [deviceFiles, pending.safeName],
  );

  const selectedFiles = useMemo(() => {
    const set = new Set(selectedNames);
    return candidates.filter((f) => set.has(f.name));
  }, [candidates, selectedNames]);

  const freedBytes = useMemo(
    () => selectedFiles.reduce((sum, f) => sum + f.size, 0),
    [selectedFiles],
  );
  const stillNeededBytes = Math.max(0, pending.overflowBytes - freedBytes);
  const isEnough = stillNeededBytes === 0 && selectedFiles.length > 0;
  const projectedFreeAfter = pending.availableBytes + freedBytes - pending.requiredBytes;

  const toggleFile = (name: string) => {
    setSelectedNames((prev) =>
      prev.includes(name) ? prev.filter((n) => n !== name) : [...prev, name],
    );
  };

  return (
    <>
      {/* Header */}
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <GlassDialogTitle className="flex items-center gap-2 text-sm font-medium text-neutral-950 dark:text-white">
            <HardDrive className="h-4 w-4 shrink-0 text-amber-500" />
            <span>键盘闪存空间不足 · 选择旧文件替换写入</span>
          </GlassDialogTitle>
          <GlassDialogDescription className="mt-1 text-xs font-normal leading-relaxed text-neutral-500 dark:text-neutral-400">
            写入{" "}
            <span className="font-mono font-medium text-neutral-800 dark:text-neutral-100">
              {pending.safeName}
            </span>{" "}
            需 {formatBytes(pending.requiredBytes)}，当前预计剩余{" "}
            {formatBytes(pending.availableBytes)}，至少还需腾出{" "}
            <span className="font-mono font-medium text-red-600 dark:text-red-400">
              {formatBytes(pending.overflowBytes)}
            </span>
            。勾选下方旧文件，将自动先删除再继续写入。
          </GlassDialogDescription>
        </div>
      </div>

      {/* Live Freed Space Status Strip */}
      <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl bg-black/[0.04] px-3 py-2 text-xs tabular-nums dark:bg-white/[0.06]">
        <div className="flex items-center gap-2">
          <span className="text-neutral-600 dark:text-neutral-300">
            已选 <strong className="font-mono">{selectedFiles.length}</strong> 个旧文件
          </span>
          {freedBytes > 0 && (
            <span className="font-mono text-emerald-600 dark:text-emerald-400">
              可释放 {formatBytes(freedBytes)}
            </span>
          )}
        </div>

        {isEnough ? (
          <span className="rounded-full bg-emerald-500/15 px-2.5 py-0.5 font-mono text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
            空间已足够（写入后约剩 {formatBytes(Math.max(0, projectedFreeAfter))}）
          </span>
        ) : (
          <span className="rounded-full bg-amber-500/15 px-2.5 py-0.5 font-mono text-[11px] font-medium text-amber-700 dark:text-amber-300">
            还需释放 {formatBytes(stillNeededBytes)}
          </span>
        )}
      </div>

      {/* Visual Selectable Flash Files Grid */}
      {candidates.length === 0 ? (
        <div className="mt-4 rounded-2xl bg-black/[0.03] px-4 py-8 text-center text-xs text-neutral-500 dark:bg-white/[0.04] dark:text-neutral-400">
          当前闪存中没有可删除的旧动画文件（系统配置受保护）。建议先压缩素材体积，或调高闪存容量上限。
        </div>
      ) : (
        <div className="apple-scroll mt-3.5 grid max-h-[46vh] grid-cols-3 gap-2.5 overflow-y-auto pr-1 sm:grid-cols-4 md:grid-cols-5">
          {candidates.map((file) => {
            const key = makeDevicePreviewKey(file.name, file.size);
            const preview = devicePreviews[key];
            const selected = selectedNames.includes(file.name);

            return (
              <button
                key={`${file.index}-${file.name}`}
                type="button"
                onClick={() => toggleFile(file.name)}
                className={`group flex cursor-pointer flex-col text-left transition-transform active:scale-[0.98]`}
              >
                <div
                  className={`relative flex aspect-square w-full items-center justify-center overflow-hidden rounded-xl bg-neutral-950 transition-all ${
                    selected
                      ? "ring-2 ring-red-500 ring-offset-1 ring-offset-white dark:ring-offset-neutral-900"
                      : "outline-1 -outline-offset-1 outline-black/10 group-hover:outline-red-400/60 dark:outline-white/12"
                  }`}
                >
                  {preview?.thumbnail ? (
                    <img
                      src={preview.thumbnail}
                      alt={file.name}
                      className={`pixelated h-full w-full object-contain transition-opacity ${
                        selected ? "opacity-65" : ""
                      }`}
                    />
                  ) : (
                    <span className="font-mono text-[11px] text-white/50">{file.ext}</span>
                  )}

                  {/* Selection Checkbox Badge */}
                  <span
                    className={`absolute top-1.5 right-1.5 flex h-5 w-5 items-center justify-center rounded-full border transition-colors ${
                      selected
                        ? "border-red-500 bg-red-500 text-white shadow-sm"
                        : "border-white/40 bg-black/55 text-transparent group-hover:border-white/80"
                    }`}
                  >
                    <Check className="h-3 w-3" strokeWidth={2.6} />
                  </span>

                  {selected && (
                    <span className="absolute bottom-1.5 left-1.5 inline-flex items-center gap-0.5 rounded-full bg-red-600/90 px-1.5 py-0.5 text-[9px] font-medium text-white backdrop-blur-md">
                      <Trash2 className="h-2.5 w-2.5" />
                      <span>待删除</span>
                    </span>
                  )}
                </div>

                <div className="mt-1 px-0.5">
                  <div className="truncate font-mono text-[10.5px] font-medium text-neutral-900 dark:text-white">
                    {file.name}
                  </div>
                  <div className="font-mono text-[10px] text-neutral-500 tabular-nums dark:text-neutral-400">
                    {formatBytes(file.size)}
                  </div>
                </div>
              </button>
            );
          })}
        </div>
      )}

      {/* Single-Row Footer Actions */}
      <div className="mt-4 flex flex-wrap items-center justify-between gap-2.5">
        <GlassDialogClose
          variant="quiet"
          onClick={() => onForceUpload(pending)}
          className="!h-9 !w-auto !px-3.5 !text-xs !font-normal"
        >
          忽略上限直接写入
        </GlassDialogClose>

        <div className="flex items-center gap-2">
          <GlassDialogClose
            variant="quiet"
            className="!h-9 !w-auto !px-4 !text-xs !font-normal"
          >
            取消
          </GlassDialogClose>
          <GlassDialogClose
            variant="solid"
            disabled={!isEnough}
            onClick={() => onConfirmDeleteAndUpload(pending, selectedFiles)}
            className="!h-9 !w-auto !bg-blue-600 !px-4 !text-xs !font-medium !text-white hover:!bg-blue-500 disabled:!opacity-45"
          >
            {isBusy
              ? `排队删 ${selectedFiles.length} 个并写入`
              : `先删 ${selectedFiles.length} 个并写入`}
          </GlassDialogClose>
        </div>
      </div>
    </>
  );
}

export function FlashSpaceReplaceModal({
  pending,
  deviceFiles,
  devicePreviews,
  isBusy,
  onClose,
  onConfirmDeleteAndUpload,
  onForceUpload,
}: FlashSpaceReplaceModalProps) {
  const [renderedPending, setRenderedPending] = useState<PendingFlashOverflowUpload | null>(pending);
  if (pending !== null && pending !== renderedPending) {
    setRenderedPending(pending);
  }
  const active = pending ?? renderedPending;

  return (
    <GlassDialog
      open={pending !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <GlassDialogContent tint={0.96} className="w-[min(42rem,calc(100vw-2rem))] p-5">
        {active && (
          <FlashSpaceReplaceBody
            key={`${active.safeName}_${active.requiredBytes}_${active.overflowBytes}`}
            pending={active}
            deviceFiles={deviceFiles}
            devicePreviews={devicePreviews}
            isBusy={isBusy}
            onConfirmDeleteAndUpload={onConfirmDeleteAndUpload}
            onForceUpload={onForceUpload}
          />
        )}
      </GlassDialogContent>
    </GlassDialog>
  );
}
