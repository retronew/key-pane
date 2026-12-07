import {
  BookmarkPlus,
  Download,
  Film,
  RefreshCw,
  Repeat2,
  Upload,
  Zap,
} from "lucide-react";
import {
  GlassActionButton,
  GlassButton,
  GlassButtonGroup,
  GlassButtonGroupItem,
  GlassButtonGroupSeparator,
  GlassTabs,
} from "@/components/liquid-glass";
import { RangeSlider } from "@/components/liquid-glass/controls/RangeSlider";
import { Switch } from "@/components/liquid-glass/controls/Switch";
import { GlassInput } from "@/components/liquid-glass/glass-input";
import { AppTooltip } from "@/components/ui/AppTooltip";
import { maxFramesForTargetKB } from "@/lib/flashOptimizer";
import { formatBytes, formatEta } from "@/lib/format";
import type {
  EditSettings,
  EncodedAnimationStats,
  FitMode,
  ScreenSpec,
} from "@/types/screen";
import type { AppTheme } from "./FloatingHeader";

interface FloatingInspectorProps {
  theme: AppTheme;
  connected: boolean;
  hasMedia: boolean;
  isBusy: boolean;
  screenSpec: ScreenSpec;
  settings: EditSettings;
  stats: EncodedAnimationStats | null;
  rawFrameCount: number;
  targetFileName: string;
  uploadResetKey: number;
  flashCapacityBytes: number | null;
  remainingFlashBytes: number | null;
  onChangeFileName: (name: string) => void;
  onRegenerateFileName: () => void;
  onUpdateSettings: (patch: Partial<EditSettings>) => void;
  onApplyFitMode: (mode: FitMode) => void;
  onFindGoldenLoop: () => Promise<void>;
  onUploadOrConnect: () => Promise<void>;
  onExportCrs: () => void;
  onExportGif: () => void;
  onSavePreset: () => Promise<void>;
}

const BG_SWATCHES = ["#000000", "#111827", "#ffffff", "#0f172a"];
const INSPECTOR_INPUT_OPTICS = {
  shadow: 1,
  shadowSoftness: 1,
  shadowOffset: 1,
  shadowFlush: false,
} as const;

export function FloatingInspector({
  theme,
  connected,
  hasMedia,
  isBusy,
  screenSpec,
  settings,
  stats,
  rawFrameCount,
  targetFileName,
  uploadResetKey,
  flashCapacityBytes,
  remainingFlashBytes,
  onChangeFileName,
  onRegenerateFileName,
  onUpdateSettings,
  onApplyFitMode,
  onFindGoldenLoop,
  onUploadOrConnect,
  onExportCrs,
  onExportGif,
  onSavePreset,
}: FloatingInspectorProps) {
  const bytesPerFrame = screenSpec.width * screenSpec.height * 2;
  const unoptimizedBytes = rawFrameCount > 0 ? 20 + rawFrameCount * (2 + bytesPerFrame) : 0;
  const savedPercent =
    stats && unoptimizedBytes > 0
      ? Math.max(0, Math.round((1 - stats.totalBytes / unoptimizedBytes) * 100))
      : 0;

  const activePreset: "fast" | "balanced" | "original" | null =
    settings.targetFps === 10 && settings.deduplicateFrames && settings.similarityThreshold >= 2
      ? "fast"
      : settings.targetFps === 15 &&
          settings.deduplicateFrames &&
          settings.similarityThreshold >= 1 &&
          settings.similarityThreshold < 2
        ? "balanced"
        : settings.targetFps === 0 && !settings.deduplicateFrames && settings.maxFrames >= 255
          ? "original"
          : null;
  const maxFrameLimit = Math.max(4, Math.min(255, rawFrameCount || 255));
  const currentMaxFrames = Math.min(maxFrameLimit, settings.maxFrames);
  const budget512 = maxFramesForTargetKB(512, screenSpec.width, screenSpec.height);
  const budget256 = maxFramesForTargetKB(256, screenSpec.width, screenSpec.height);
  const budget128 = maxFramesForTargetKB(128, screenSpec.width, screenSpec.height);
  const activeSizeBudget =
    settings.maxFrames >= 255
      ? "0"
      : settings.maxFrames === budget512
        ? "512"
        : settings.maxFrames === budget256
          ? "256"
          : settings.maxFrames === budget128
            ? "128"
            : null;

  return (
    /* Apple macOS silver-mist inspector surface so white WebGL sliders, switches & glass pills pop crisply */
    <aside className="flex min-h-0 w-[308px] shrink-0 flex-col border-l border-black/[0.08] bg-[#eceef2] dark:border-white/[0.07] dark:bg-[#14151a]">
      <div className="apple-scroll flex-1 divide-y divide-black/[0.06] overflow-x-hidden overflow-y-auto px-4 dark:divide-white/[0.07]">
        {/* Section 1: Output & Fast Flash */}
        <div className="space-y-3 py-4">
          <div className="space-y-1">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-medium tracking-wide whitespace-nowrap text-neutral-500 dark:text-neutral-400">
                压缩与提速
              </span>

              {stats && savedPercent > 0 ? (
                <span className="shrink-0 rounded-full bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[10px] font-medium whitespace-nowrap text-emerald-700 tabular-nums dark:bg-emerald-500/20 dark:text-emerald-300">
                  -{savedPercent}%
                </span>
              ) : !stats ? (
                <span className="shrink-0 font-mono text-[11px] font-normal whitespace-nowrap text-neutral-400">
                  待载入
                </span>
              ) : null}
            </div>

            {stats && (
              <div className="flex items-center justify-between font-mono text-[11px] font-normal whitespace-nowrap text-neutral-600 tabular-nums dark:text-neutral-300">
                <span>
                  {formatBytes(stats.totalBytes)} · {stats.outputFrameCount}F
                </span>
                <span className="text-neutral-500 dark:text-neutral-400">
                  预计写入 ~{formatEta(stats.estimatedUploadSec)}
                </span>
              </div>
            )}
          </div>

          <GlassTabs
            aria-label="智能压缩预设"
            size="sm"
            value={activePreset}
            onValueChange={(val) => {
              if (val === "fast") {
                onUpdateSettings({
                  targetFps: 10,
                  deduplicateFrames: true,
                  similarityThreshold: 2.5,
                  maxFrames: Math.min(48, maxFrameLimit),
                });
              } else if (val === "balanced") {
                onUpdateSettings({
                  targetFps: 15,
                  deduplicateFrames: true,
                  similarityThreshold: 1.5,
                  maxFrames: Math.min(96, maxFrameLimit),
                });
              } else if (val === "original") {
                onUpdateSettings({
                  targetFps: 0,
                  deduplicateFrames: false,
                  similarityThreshold: 0,
                  maxFrames: 255,
                });
              }
            }}
            className="w-full justify-between"
            options={[
              { value: "fast", label: "极限瘦身" },
              { value: "balanced", label: "智能均衡" },
              { value: "original", label: "原画" },
            ]}
          />

          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-[11px] text-neutral-500 dark:text-neutral-400">
              <span>帧率上限</span>
              <span className="font-mono tabular-nums">
                {stats ? `${stats.effectiveFps.toFixed(1)} FPS` : "—"}
              </span>
            </div>
            <GlassTabs
              aria-label="帧率上限"
              size="sm"
              value={String(settings.targetFps)}
              onValueChange={(v) => onUpdateSettings({ targetFps: Number(v) })}
              className="w-full justify-between"
              options={[
                { value: "0", label: "原速" },
                { value: "20", label: "20" },
                { value: "15", label: "15" },
                { value: "12", label: "12" },
                { value: "10", label: "10" },
                { value: "8", label: "8" },
              ]}
            />
          </div>

          <div className="space-y-2 pt-0.5 [&>div]:flex [&>div]:w-full [&>div]:justify-between">
            <Switch
              theme={theme}
              size="sm"
              labelSide="left"
              label="自动裁掉重复循环"
              description={
                stats && (stats.loopTrimmedCount ?? 0) > 0
                  ? `已无损裁掉重复周期 ${stats.loopTrimmedCount} 帧`
                  : undefined
              }
              checked={settings.autoLoopTrim}
              onChange={(checked) => onUpdateSettings({ autoLoopTrim: checked })}
              disabled={!hasMedia}
              color="#10b981"
            />

            <Switch
              theme={theme}
              size="sm"
              labelSide="left"
              label="智能合并相似帧"
              description={
                stats && stats.dedupedCount > 0 ? `算法已省去 ${stats.dedupedCount} 帧` : undefined
              }
              checked={settings.deduplicateFrames}
              onChange={(checked) => onUpdateSettings({ deduplicateFrames: checked })}
              disabled={!hasMedia}
              color="#10b981"
            />
          </div>

          {rawFrameCount >= 8 && (
            <div className="space-y-1.5">
              <span className="block text-[11px] text-neutral-500 dark:text-neutral-400">
                保高帧率瘦身模式
              </span>
              <GlassButtonGroup
                size="sm"
                aria-label="保高帧率瘦身"
                className="w-full justify-between bg-white text-neutral-800 dark:bg-neutral-800 dark:text-neutral-100"
              >
                <AppTooltip
                  content="在长动画中自动寻找首尾最无缝的短循环区间，保留原速高帧率同时砍掉 60–80% 体积"
                  side="top"
                >
                  <GlassButtonGroupItem
                    aria-label="找无缝短循环"
                    onClick={() => void onFindGoldenLoop()}
                    className="flex-1"
                  >
                    <Repeat2 className="mr-1 text-emerald-600 dark:text-emerald-400" />
                    <span className="text-[11px] font-normal">无缝短循环</span>
                  </GlassButtonGroupItem>
                </AppTooltip>
                <GlassButtonGroupSeparator />
                <AppTooltip
                  content="动态变帧率：不限动作段帧率，仅合并静止/缓慢过渡帧并累加延时，兼顾丝滑与体积"
                  side="top"
                >
                  <GlassButtonGroupItem
                    aria-label="丝滑变帧率"
                    onClick={() => {
                      const vfrCap = Math.max(10, Math.min(rawFrameCount, Math.round(rawFrameCount * 0.55)));
                      onUpdateSettings({
                        targetFps: 0,
                        deduplicateFrames: true,
                        autoLoopTrim: true,
                        similarityThreshold: 3.0,
                        maxFrames: vfrCap >= maxFrameLimit ? 255 : vfrCap,
                      });
                    }}
                    className="flex-1"
                  >
                    <Zap className="mr-1 text-blue-600 dark:text-blue-400" />
                    <span className="text-[11px] font-normal">丝滑 VFR</span>
                  </GlassButtonGroupItem>
                </AppTooltip>
              </GlassButtonGroup>
            </div>
          )}

          {rawFrameCount > 4 && (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-[11px] text-neutral-500 dark:text-neutral-400">
                <span>目标体积上限</span>
                <span className="font-mono tabular-nums">
                  {settings.maxFrames >= maxFrameLimit ? "不限" : `≤ ${currentMaxFrames}F`}
                </span>
              </div>
              <GlassTabs
                aria-label="目标体积上限"
                size="sm"
                value={activeSizeBudget}
                onValueChange={(v) => {
                  if (v === "0") onUpdateSettings({ maxFrames: 255 });
                  else if (v === "512") onUpdateSettings({ maxFrames: budget512 });
                  else if (v === "256") onUpdateSettings({ maxFrames: budget256 });
                  else if (v === "128") onUpdateSettings({ maxFrames: budget128 });
                }}
                className="w-full justify-between"
                options={[
                  { value: "0", label: "不限" },
                  { value: "512", label: "512K" },
                  { value: "256", label: "256K" },
                  { value: "128", label: "128K" },
                ]}
              />
            </div>
          )}

          {settings.deduplicateFrames && (
            <div className="space-y-2 pt-0.5">
              <RangeSlider
                theme={theme}
                size="sm"
                label={`感知合并阈值 ${settings.similarityThreshold.toFixed(1)}%${settings.similarityThreshold === 0 ? " (严格无损)" : ""}`}
                min={0}
                max={8}
                step={0.5}
                value={settings.similarityThreshold}
                onChange={(v) =>
                  onUpdateSettings({ similarityThreshold: Number(v.toFixed(1)) })
                }
                showValue={false}
                color="#10b981"
              />

              {rawFrameCount > 4 && (
                <RangeSlider
                  theme={theme}
                  size="sm"
                  label={`运动关键帧上限 ${settings.maxFrames >= maxFrameLimit ? `不限 (${maxFrameLimit}F)` : `${currentMaxFrames} 帧`}`}
                  min={4}
                  max={maxFrameLimit}
                  step={1}
                  value={currentMaxFrames}
                  onChange={(v) => {
                    const next = Math.round(v);
                    onUpdateSettings({ maxFrames: next >= maxFrameLimit ? 255 : next });
                  }}
                  showValue={false}
                  color="#2563eb"
                />
              )}
            </div>
          )}
        </div>

        {/* Section 2: Framing & Look */}
        <div className="space-y-3 py-4">
          <span className="block text-[11px] font-medium tracking-wide text-neutral-500 dark:text-neutral-400">
            画面与色彩
          </span>

          <div className="flex items-center justify-between gap-2">
            <span className="text-xs text-neutral-600 dark:text-neutral-300">适配</span>
            <GlassTabs
              aria-label="画面适配模式"
              size="sm"
              value={settings.fitMode}
              onValueChange={onApplyFitMode}
              options={[
                { value: "cover", label: "填满" },
                { value: "contain", label: "完整" },
                { value: "stretch", label: "拉伸" },
              ]}
            />
          </div>

          <div className="flex items-center justify-between gap-2">
            <span className="text-xs text-neutral-600 dark:text-neutral-300">底色</span>
            <div className="flex items-center gap-1.5">
              {BG_SWATCHES.map((hex) => (
                <AppTooltip key={hex} content={`背景填充色 ${hex}`} side="top">
                  <button
                    type="button"
                    onClick={() => onUpdateSettings({ bgColor: hex })}
                    className={`h-4.5 w-4.5 rounded-full border transition-transform active:scale-90 ${
                      settings.bgColor.toLowerCase() === hex
                        ? "scale-110 border-blue-600 ring-2 ring-blue-500/30"
                        : "border-black/15 dark:border-white/25"
                    }`}
                    style={{ backgroundColor: hex }}
                    aria-label={`选择底色 ${hex}`}
                  />
                </AppTooltip>
              ))}
              <AppTooltip content="自定义拾色器" side="top">
                <input
                  type="color"
                  value={settings.bgColor}
                  onChange={(e) => onUpdateSettings({ bgColor: e.target.value })}
                  aria-label="自定义底色"
                  className="h-4.5 w-4.5 cursor-pointer rounded-full border-0 bg-transparent"
                />
              </AppTooltip>
            </div>
          </div>

          <div className="space-y-2 pt-0.5">
            <RangeSlider
              theme={theme}
              size="sm"
              label={`倍速 ${settings.speed.toFixed(2)}×`}
              min={25}
              max={300}
              step={5}
              value={Math.round(settings.speed * 100)}
              onChange={(v) => onUpdateSettings({ speed: Number((v / 100).toFixed(2)) })}
              showValue={false}
              color="#2563eb"
            />
            <RangeSlider
              theme={theme}
              size="sm"
              label={`亮度 ${settings.brightness}%`}
              min={50}
              max={200}
              step={5}
              value={settings.brightness}
              onChange={(v) => onUpdateSettings({ brightness: Math.round(v) })}
              showValue={false}
              color="#2563eb"
            />
            <RangeSlider
              theme={theme}
              size="sm"
              label={`对比度 ${settings.contrast}%`}
              min={50}
              max={200}
              step={5}
              value={settings.contrast}
              onChange={(v) => onUpdateSettings({ contrast: Math.round(v) })}
              showValue={false}
              color="#2563eb"
            />
          </div>

          <div className="space-y-2.5 pt-1 [&>div]:flex [&>div]:w-full [&>div]:justify-between">
            <Switch
              theme={theme}
              size="sm"
              labelSide="left"
              label="RGB565 抖动抗色带"
              checked={settings.dither}
              onChange={(checked) => onUpdateSettings({ dither: checked })}
              disabled={!hasMedia}
              color="#2563eb"
            />
            <Switch
              theme={theme}
              size="sm"
              labelSide="left"
              label="像素画锐利采样"
              checked={settings.pixelated}
              onChange={(checked) => onUpdateSettings({ pixelated: checked })}
              disabled={!hasMedia}
              color="#2563eb"
            />
            <Switch
              theme={theme}
              size="sm"
              labelSide="left"
              label="黑白反色"
              checked={settings.invert}
              onChange={(checked) => onUpdateSettings({ invert: checked })}
              disabled={!hasMedia}
              color="#2563eb"
            />
          </div>
        </div>

        {/* Section 3: Flash Filename */}
        <div className="space-y-2 py-4">
          <div className="flex items-center justify-between text-[11px]">
            <span className="font-medium tracking-wide text-neutral-500 dark:text-neutral-400">
              闪存文件名
            </span>
            <span className="font-mono text-neutral-400">8.3 .CRS</span>
          </div>
          <div className="flex items-center gap-2">
            <GlassInput
              size="sm"
              value={targetFileName}
              onValueChange={(v) => onChangeFileName(v.toUpperCase())}
              optics={INSPECTOR_INPUT_OPTICS}
              maxLength={12}
              clearLabel="清空"
              placeholder="M0000001.CRS"
              className="w-full flex-1 font-mono"
            />
            <AppTooltip content="随机生成 8.3 大写闪存文件名" side="top">
              <GlassButton
                material="tinted"
                size="sm"
                aria-label="随机生成文件名"
                onClick={onRegenerateFileName}
                icon={<RefreshCw />}
                className="w-8 shrink-0 !px-0 bg-white text-neutral-700 dark:bg-neutral-800 dark:text-neutral-200"
              />
            </AppTooltip>
          </div>

          {connected &&
            flashCapacityBytes !== null &&
            remainingFlashBytes !== null &&
            stats &&
            stats.totalBytes > remainingFlashBytes && (
              <div className="rounded-xl border border-red-500/25 bg-red-500/10 px-2.5 py-2 text-[11px] leading-relaxed text-red-700 dark:border-red-400/30 dark:text-red-300">
                预计超出键盘剩余空间{" "}
                <span className="font-mono font-medium tabular-nums">
                  {formatBytes(stats.totalBytes - Math.max(0, remainingFlashBytes))}
                </span>
                （当前仅剩{" "}
                <span className="font-mono tabular-nums">
                  {formatBytes(Math.max(0, remainingFlashBytes))}
                </span>
                ），建议先裁剪/瘦身或在闪存页清理旧文件。
              </div>
            )}
        </div>
      </div>

      {/* Sticky Action Footer — exact 108px height to align pixel-for-pixel with StudioStage bottom bar */}
      <div className="flex h-[108px] shrink-0 flex-col justify-center gap-2 border-t border-black/[0.08] px-4 dark:border-white/[0.07]">
        <GlassActionButton
          material="tinted"
          size="md"
          disabled={!hasMedia || !stats}
          onAction={onUploadOrConnect}
          pendingLabel={connected ? (isBusy ? "正在加入队列..." : "正在写入...") : "连接中..."}
          successLabel={isBusy ? "已加入队列" : "写入完成"}
          errorLabel="重试写入"
          resetAfter={1800}
          resetKey={uploadResetKey}
          icon={<Upload />}
          className="w-full bg-blue-600 text-white"
        >
          {!connected
            ? "连接并写入键盘"
            : stats
              ? isBusy
                ? `加入写入队列 · ${formatBytes(stats.totalBytes)}`
                : `写入键盘 · ${formatBytes(stats.totalBytes)}`
              : "写入键盘闪存"}
        </GlassActionButton>

        <GlassButtonGroup
          size="sm"
          aria-label="导出与收藏"
          className="w-full justify-between bg-white text-neutral-800 dark:bg-neutral-800 dark:text-neutral-100"
        >
          <GlassButtonGroupItem
            disabled={!hasMedia || !stats}
            onClick={onExportCrs}
            aria-label="导出 CRS"
            className="flex-1"
          >
            <Download className="mr-1" />
            <span className="text-[11px] font-normal">导出 CRS</span>
          </GlassButtonGroupItem>
          <GlassButtonGroupSeparator />
          <GlassButtonGroupItem
            disabled={!hasMedia || !stats}
            onClick={onExportGif}
            aria-label="转存 GIF"
            className="flex-1"
          >
            <Film className="mr-1" />
            <span className="text-[11px] font-normal">转 GIF</span>
          </GlassButtonGroupItem>
          <GlassButtonGroupSeparator />
          <AppTooltip content="收藏当前效果与参数到本地资源库" side="top">
            <GlassButtonGroupItem
              disabled={!hasMedia || isBusy}
              onClick={onSavePreset}
              aria-label="收藏到本地库"
            >
              <BookmarkPlus />
            </GlassButtonGroupItem>
          </AppTooltip>
        </GlassButtonGroup>
      </div>
    </aside>
  );
}
