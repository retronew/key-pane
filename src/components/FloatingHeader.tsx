import {
  Check,
  ChevronDown,
  Clock,
  Cpu,
  HardDrive,
  Link2,
  Link2Off,
  ListOrdered,
  Monitor,
  Moon,
  PlugZap,
  Sparkles,
  Sun,
  Unplug,
  X,
} from "lucide-react";
import { useState } from "react";
import { GlassButton, GlassTabs } from "@/components/liquid-glass";
import {
  GlassPopover,
  GlassPopoverContent,
  GlassPopoverTrigger,
} from "@/components/liquid-glass/glass-popover";
import { AppTooltip } from "@/components/ui/AppTooltip";
import { NumberField } from "@/components/ui/NumberField";
import { formatBytes, formatEta, formatSpeed } from "@/lib/format";
import {
  SCREEN_PRESETS,
  type ScreenMagic,
  type ScreenSpec,
  type TransferProgress,
} from "@/types/screen";

export type WorkspaceView = "studio" | "vault";
export type AppTheme = "light" | "dark";

const MAGIC_TIPS: Record<ScreenMagic, string> = {
  ANIM: "ANIM — 主彩屏 16-bit RGB565 动图格式（适用于 128×128、160×80、240×135 等 TFT 主屏）",
  AUXI: "AUXI — 辅助彩屏 RGB565 格式（适用于 70×40 等副屏 / 信息展示彩屏）",
  ABIT: "ABIT — 单色 1-bit 位图格式（适用于黑白 OLED / 辅助文本屏 BW_TEXT.ABW）",
};

export interface QueueItemSummary {
  id: string;
  label: string;
}

interface FloatingHeaderProps {
  theme: AppTheme;
  activeView: WorkspaceView;
  onChangeView: (view: WorkspaceView) => void;
  onToggleTheme: () => void;
  connected: boolean;
  deviceName: string;
  lastDeviceName: string;
  autoReconnect: boolean;
  onToggleAutoReconnect: () => void;
  deviceFileCount: number;
  libraryCount: number;
  hasAuxDisplay: boolean;
  screenSpec: ScreenSpec;
  detectedSpec: ScreenSpec | null;
  isBusy: boolean;
  transfer: TransferProgress | null;
  activeTaskLabel: string | null;
  queuedTasks: QueueItemSummary[];
  onConnect: () => Promise<void>;
  onDisconnect: () => Promise<void>;
  onSyncTime: () => Promise<void>;
  onChangeSpec: (spec: ScreenSpec) => void;
  onCancelTransfer: () => void;
  onCancelQueuedTask: (id: string) => void;
  onClearQueue: () => void;
}

function getShortTitle(spec: ScreenSpec): string {
  if (spec.source === "device") return "设备自动识别";
  if (spec.width === 128 && spec.height === 128) return "方形主屏";
  if (spec.width === 70 && spec.height === 40) return "辅助小屏";
  if (spec.width === 160 && spec.height === 80) return "横向长条屏";
  if (spec.width === 240 && spec.height === 135) return "宽幅彩屏";
  if (spec.width === 80 && spec.height === 160) return "竖向副屏";
  return "自定义规格";
}

function AspectMiniature({
  width,
  height,
  active,
}: {
  width: number;
  height: number;
  active: boolean;
}) {
  const maxW = 24;
  const maxH = 18;
  const scale = Math.min(maxW / Math.max(1, width), maxH / Math.max(1, height));
  const rw = Math.max(7, Math.round(width * scale));
  const rh = Math.max(6, Math.round(height * scale));
  return (
    <div className="flex h-6 w-7 shrink-0 items-center justify-center">
      <div
        className={`rounded-[3px] border-[1.5px] transition-colors ${
          active
            ? "border-blue-600 bg-blue-500/20 dark:border-blue-400 dark:bg-blue-400/25"
            : "border-neutral-400/75 bg-black/[0.04] dark:border-neutral-500 dark:bg-white/[0.07]"
        }`}
        style={{ width: rw, height: rh }}
      />
    </div>
  );
}

export function FloatingHeader({
  theme,
  activeView,
  onChangeView,
  onToggleTheme,
  connected,
  deviceName,
  lastDeviceName,
  autoReconnect,
  onToggleAutoReconnect,
  deviceFileCount,
  libraryCount,
  hasAuxDisplay,
  screenSpec,
  detectedSpec,
  isBusy,
  transfer,
  activeTaskLabel,
  queuedTasks,
  onConnect,
  onDisconnect,
  onSyncTime,
  onChangeSpec,
  onCancelTransfer,
  onCancelQueuedTask,
  onClearQueue,
}: FloatingHeaderProps) {
  const [specOpen, setSpecOpen] = useState(false);
  const [customW, setCustomW] = useState(screenSpec.width);
  const [customH, setCustomH] = useState(screenSpec.height);
  const [customMagic, setCustomMagic] = useState<ScreenMagic>(screenSpec.magic);

  const specOptions: ScreenSpec[] = detectedSpec
    ? [detectedSpec, ...SCREEN_PRESETS.filter((p) => p.id !== detectedSpec.id)]
    : SCREEN_PRESETS;

  const isTransferActive =
    transfer !== null &&
    (transfer.phase === "opening" ||
      transfer.phase === "transferring" ||
      transfer.phase === "closing");

  const handleApplyCustom = () => {
    const w = Math.max(16, Math.min(480, Math.round(customW) || 128));
    const h = Math.max(16, Math.min(480, Math.round(customH) || 128));
    onChangeSpec({
      id: `custom-${w}x${h}-${customMagic.toLowerCase()}`,
      label: `${w} × ${h} (${customMagic})`,
      width: w,
      height: h,
      magic: customMagic,
      source: "custom",
    });
    setSpecOpen(false);
  };

  return (
    <header className="shrink-0 border-b border-black/[0.06] bg-white/90 backdrop-blur-xl dark:border-white/[0.07] dark:bg-[#111216]/90">
      {/* Compact 52px Apple desktop toolbar */}
      <div className="grid h-[52px] grid-cols-[1fr_auto_1fr] items-center gap-3 px-4">
        {/* Left: Wordmark + High-Contrast Screen Spec Popover Trigger */}
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-neutral-900 text-white dark:bg-white dark:text-neutral-950">
            <Monitor className="h-3.5 w-3.5" strokeWidth={2} />
          </div>
          <span className="truncate text-[13px] font-medium tracking-tight text-neutral-900 dark:text-white">
            KeyPane
          </span>

          <AppTooltip
            content={`KeyPane v${__APP_VERSION__} · 构建 ${__APP_BUILD_TIME__} · #${__APP_COMMIT__}（每次部署自动更新）`}
            side="bottom"
          >
            <span className="hidden shrink-0 cursor-default rounded-full bg-black/[0.045] px-2 py-0.5 font-mono text-[10px] font-normal text-neutral-500 tabular-nums dark:bg-white/[0.07] dark:text-neutral-400 xl:inline-flex">
              v{__APP_VERSION__} · {__APP_BUILD_SHORT__}
            </span>
          </AppTooltip>

          {/* Native Liquid Glass Popover (morph) with content brightness washout suppressed for crisp blue accents */}
          <GlassPopover
            open={specOpen}
            onOpenChange={(open) => {
              setSpecOpen(open);
              if (open) {
                queueMicrotask(() => {
                  setCustomW(screenSpec.width);
                  setCustomH(screenSpec.height);
                  setCustomMagic(screenSpec.magic);
                });
              }
            }}
            from="top"
          >
            <GlassPopoverTrigger
              disabled={isBusy}
              className="!h-8 !gap-1.5 !px-3 !text-xs !font-normal"
            >
              <span className="inline-flex h-4 w-4 items-center justify-center rounded-[4px] border border-blue-600/60 bg-blue-500/12 text-blue-600 dark:border-blue-400/60 dark:text-blue-300">
                <span className="block h-1.5 w-1.5 rounded-[1px] bg-current" />
              </span>
              <span className="font-mono font-medium tabular-nums">
                {screenSpec.width}×{screenSpec.height}
              </span>
              <span className="rounded bg-black/[0.07] px-1 py-0.2 font-mono text-[10px] opacity-75 dark:bg-white/[0.12]">
                {screenSpec.magic}
              </span>
              <ChevronDown
                className={`!size-3.5 opacity-60 transition-transform duration-150 ${specOpen ? "rotate-180" : ""}`}
              />
            </GlassPopoverTrigger>

            <GlassPopoverContent
              data-glass-soft-lit=""
              over="edge"
              side="bottom"
              align="start"
              className="!w-[356px] !p-3.5"
            >
              <div className="flex items-center justify-between px-0.5">
                <span className="text-xs font-medium text-neutral-900 dark:text-white">
                  选择屏幕规格
                </span>
                <span className="font-mono text-[11px] font-normal text-neutral-500 tabular-nums dark:text-neutral-400">
                  当前 {screenSpec.width}×{screenSpec.height}
                </span>
              </div>

              {/* Visual Aspect-Ratio Preset Grid (translucent frosted tiles stay crisp over colorful canvas) */}
              <div className="grid grid-cols-2 gap-1.5">
                {specOptions.map((opt) => {
                  const selected = opt.id === screenSpec.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      data-glass-pick=""
                      onClick={() => {
                        onChangeSpec(opt);
                        setSpecOpen(false);
                      }}
                      className={`flex items-center gap-2 rounded-xl px-2.5 py-2 text-left transition-colors ${
                        selected
                          ? "bg-blue-600/14 text-blue-700 ring-1 ring-blue-500/40 dark:bg-blue-500/24 dark:text-blue-300"
                          : "bg-black/[0.04] text-neutral-800 hover:bg-black/[0.08] dark:bg-white/[0.07] dark:text-neutral-100 dark:hover:bg-white/[0.13]"
                      }`}
                    >
                      <AspectMiniature width={opt.width} height={opt.height} active={selected} />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-1">
                          <span className="font-mono text-[11px] font-medium tabular-nums">
                            {opt.width}×{opt.height}
                          </span>
                          {selected && (
                            <Check className="h-3 w-3 shrink-0 text-blue-600 dark:text-blue-400" />
                          )}
                        </div>
                        <div className="truncate text-[10px] font-normal opacity-75">
                          {getShortTitle(opt)} · {opt.magic}
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>

              {/* Inline Custom Resolution with Liquid Glass NumberField & Format Tooltips */}
              <div className="border-t border-black/[0.08] pt-3 dark:border-white/[0.1]">
                <div className="mb-2 flex items-center justify-between">
                  <span className="text-[11px] font-normal text-neutral-600 dark:text-neutral-300">
                    自定义像素与格式
                  </span>
                  <div className="flex items-center gap-1">
                    {(["ANIM", "AUXI", "ABIT"] as ScreenMagic[]).map((m) => (
                      <AppTooltip key={m} content={MAGIC_TIPS[m]} side="top">
                        <button
                          type="button"
                          onClick={() => setCustomMagic(m)}
                          className={`rounded-md px-2 py-0.5 font-mono text-[10px] font-medium transition-colors ${
                            customMagic === m
                              ? "bg-neutral-900 text-white dark:bg-white dark:text-neutral-950"
                              : "bg-black/[0.05] text-neutral-700 hover:bg-black/[0.1] dark:bg-white/[0.1] dark:text-neutral-200 dark:hover:bg-white/[0.16]"
                          }`}
                        >
                          {m}
                        </button>
                      </AppTooltip>
                    ))}
                  </div>
                </div>

                <div className="flex items-center gap-1.5">
                  <NumberField
                    inPopover
                    ariaLabel="自定义宽度"
                    min={16}
                    max={480}
                    step={2}
                    value={customW}
                    onChange={setCustomW}
                    className="flex-1"
                  />
                  <span className="text-xs text-neutral-400">×</span>
                  <NumberField
                    inPopover
                    ariaLabel="自定义高度"
                    min={16}
                    max={480}
                    step={2}
                    value={customH}
                    onChange={setCustomH}
                    className="flex-1"
                  />
                  <button
                    type="button"
                    data-glass-pick=""
                    onClick={handleApplyCustom}
                    className="inline-flex h-8 shrink-0 cursor-pointer items-center justify-center rounded-full bg-blue-600/92 px-3.5 text-xs font-medium text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.35),0_2px_8px_rgba(37,99,235,0.35)] transition-[background-color,transform] duration-150 hover:bg-blue-500 active:scale-[0.97]"
                  >
                    应用
                  </button>
                </div>
              </div>
            </GlassPopoverContent>
          </GlassPopover>
        </div>

        {/* Center: Compact Traveling Glass Lens Tabs (sm = 36px) */}
        <GlassTabs
          aria-label="工作区切换"
          size="sm"
          className="justify-self-center"
          value={activeView}
          onValueChange={onChangeView}
          options={[
            {
              value: "studio",
              label: "创作台",
              icon: <Sparkles className="h-3 w-3" />,
            },
            {
              value: "vault",
              label:
                connected && deviceFileCount > 0
                  ? `闪存与素材 · ${deviceFileCount}`
                  : libraryCount > 0
                    ? `闪存与素材 · ${libraryCount}`
                    : "闪存与素材",
              icon: <HardDrive className="h-3 w-3" />,
            },
          ]}
        />

        {/* Right: Uniform compact 32px (sm) Glass actions with AppTooltips */}
        <div className="flex min-w-0 items-center justify-end gap-2">
          {connected && hasAuxDisplay && (
            <AppTooltip content="同步电脑时间至键盘辅助屏（支持排队）" side="bottom">
              <GlassButton
                material="tinted"
                size="sm"
                aria-label="同步辅助屏时间"
                onClick={onSyncTime}
                icon={<Clock />}
                className="w-8 !px-0 bg-neutral-100 text-neutral-700 dark:bg-neutral-800 dark:text-neutral-200"
              />
            </AppTooltip>
          )}

          <AppTooltip
            content={
              autoReconnect
                ? `自动连回上次设备：已开启${lastDeviceName ? `（${lastDeviceName}）` : ""} · 支持刷新与重插 USB 自动连接`
                : "自动连回上次设备：已关闭（点击开启）"
            }
            side="bottom"
          >
            <GlassButton
              material="tinted"
              size="sm"
              aria-label="切换自动连回上次设备"
              onClick={onToggleAutoReconnect}
              icon={autoReconnect ? <Link2 /> : <Link2Off />}
              className={`w-8 !px-0 ${
                autoReconnect
                  ? "bg-emerald-600/15 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300"
                  : "bg-neutral-100 text-neutral-500 dark:bg-neutral-800 dark:text-neutral-400"
              }`}
            />
          </AppTooltip>

          <AppTooltip content={theme === "light" ? "切换深色外观 (T)" : "切换浅色外观 (T)"} side="bottom">
            <GlassButton
              material="tinted"
              size="sm"
              aria-label="切换浅色或深色模式"
              onClick={onToggleTheme}
              icon={theme === "light" ? <Moon /> : <Sun />}
              className="w-8 !px-0 bg-neutral-100 text-neutral-700 dark:bg-neutral-800 dark:text-neutral-200"
            />
          </AppTooltip>

          {connected ? (
            <div className="flex items-center gap-2">
              <span className="hidden items-center gap-1.5 text-xs font-normal text-emerald-600 dark:text-emerald-400 lg:inline-flex">
                <Cpu className="h-3.5 w-3.5" />
                <span className="max-w-[110px] truncate">{deviceName}</span>
              </span>
              <GlassButton
                material="tinted"
                size="sm"
                disabled={isBusy}
                onClick={onDisconnect}
                icon={<Unplug />}
                iconPosition="start"
                className="bg-neutral-100 text-neutral-800 dark:bg-neutral-800 dark:text-neutral-100"
              >
                断开
              </GlassButton>
            </div>
          ) : (
            <GlassButton
              material="tinted"
              size="sm"
              onClick={onConnect}
              icon={<PlugZap />}
              iconPosition="start"
              className="bg-neutral-900 text-white dark:bg-white dark:text-neutral-950"
            >
              连接键盘
            </GlassButton>
          )}
        </div>
      </div>

      {/* Slim Transfer Progress + Waiting Task Queue Strip */}
      {(isTransferActive || activeTaskLabel || queuedTasks.length > 0) && (
        <div className="space-y-2 border-t border-black/[0.05] bg-neutral-50/92 px-4 py-2 dark:border-white/[0.06] dark:bg-neutral-900/85">
          {isTransferActive && transfer ? (
            <div className="flex items-center justify-between gap-4">
              <div className="min-w-0 flex-1">
                <div className="flex items-center justify-between gap-2 text-[11px]">
                  <span className="truncate font-normal text-neutral-800 dark:text-neutral-100">
                    {transfer.message}
                  </span>
                  <div className="flex shrink-0 items-center gap-2.5 font-mono text-neutral-500 tabular-nums dark:text-neutral-400">
                    <span>
                      {formatBytes(transfer.transferredBytes)} / {formatBytes(transfer.totalBytes)}
                    </span>
                    <span className="font-medium text-blue-600 dark:text-blue-400">
                      {formatSpeed(transfer.bytesPerSec)}
                    </span>
                    <span>预计剩余 {formatEta(transfer.etaSeconds)}</span>
                    <span className="font-medium text-neutral-900 dark:text-white">
                      {transfer.percent.toFixed(0)}%
                    </span>
                  </div>
                </div>
                <div className="mt-1 h-1 w-full overflow-hidden rounded-full bg-black/8 dark:bg-white/10">
                  <div
                    className="h-full rounded-full bg-blue-600 transition-[width] duration-100 dark:bg-blue-400"
                    style={{ width: `${Math.min(100, transfer.percent)}%` }}
                  />
                </div>
              </div>

              <GlassButton
                material="tinted"
                size="sm"
                onClick={onCancelTransfer}
                icon={<X />}
                iconPosition="start"
                className="bg-red-600 text-white"
              >
                中止当前
              </GlassButton>
            </div>
          ) : activeTaskLabel ? (
            <div className="flex items-center justify-between gap-3 text-[11px]">
              <span className="truncate text-neutral-700 dark:text-neutral-200">
                正在执行：{activeTaskLabel}
              </span>
              <GlassButton
                material="tinted"
                size="sm"
                onClick={onCancelTransfer}
                icon={<X />}
                iconPosition="start"
                className="bg-red-600 text-white"
              >
                中止
              </GlassButton>
            </div>
          ) : null}

          {queuedTasks.length > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-black/[0.05] pt-1.5 dark:border-white/[0.06]">
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                <span className="inline-flex shrink-0 items-center gap-1 text-[10.5px] font-medium text-neutral-500 dark:text-neutral-400">
                  <ListOrdered className="h-3 w-3" />
                  <span>等待队列 ({queuedTasks.length})</span>
                </span>
                {queuedTasks.map((task, idx) => (
                  <span
                    key={task.id}
                    className="inline-flex max-w-[220px] items-center gap-1 rounded-full border border-black/[0.08] bg-white px-2 py-0.5 text-[10.5px] font-normal text-neutral-700 shadow-[0_1px_2px_rgba(0,0,0,0.03)] dark:border-white/10 dark:bg-neutral-800 dark:text-neutral-200"
                  >
                    <span className="font-mono text-[9.5px] text-neutral-400 tabular-nums">
                      #{idx + 1}
                    </span>
                    <span className="truncate">{task.label}</span>
                    <AppTooltip content={`从队列移除：${task.label}`} side="top">
                      <button
                        type="button"
                        aria-label={`取消排队任务 ${task.label}`}
                        onClick={() => onCancelQueuedTask(task.id)}
                        className="ml-0.5 flex h-3.5 w-3.5 shrink-0 cursor-pointer items-center justify-center rounded-full text-neutral-400 transition-colors hover:bg-red-500/15 hover:text-red-600 dark:hover:text-red-400"
                      >
                        <X className="h-2.5 w-2.5" />
                      </button>
                    </AppTooltip>
                  </span>
                ))}
              </div>

              <button
                type="button"
                onClick={onClearQueue}
                className="shrink-0 cursor-pointer rounded-full px-2 py-0.5 text-[10.5px] font-normal text-neutral-500 transition-colors hover:bg-black/[0.06] hover:text-neutral-900 dark:text-neutral-400 dark:hover:bg-white/[0.08] dark:hover:text-white"
              >
                清空队列
              </button>
            </div>
          )}
        </div>
      )}
    </header>
  );
}
