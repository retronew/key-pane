import {
  NumberInput,
  NumberInputControl,
  NumberInputDecrement,
  NumberInputGroup,
  NumberInputIncrement,
  NumberInputScrubArea,
} from "@ui-sdk/react/number-input";
import { Minus, Plus } from "lucide-react";
import { GlassLayer, type GlassOptics } from "@/components/liquid-glass/glass-layer";

interface NumberFieldProps {
  value: number;
  onChange: (value: number) => void;
  min?: number;
  max?: number;
  step?: number;
  label?: string;
  suffix?: string;
  ariaLabel?: string;
  disabled?: boolean;
  /** When inside a morphing GlassPopover, avoid nested WebGL GlassLayer so it morphs smoothly in sync. */
  inPopover?: boolean;
  className?: string;
}

// Same liquid-glass field optics as GlassInput so every input shares one cohesive material.
const FIELD_OPTICS: GlassOptics = {
  outlineColor: "#000000",
  outlineAlpha: 0.13,
  outlineWidth: 0.85,
  inner: 0.25,
  reflection: 0.25,
  caustic: 0.25,
  rim: 0.75,
  mirror: 0.25,
  saturation: 2,
  shadow: 1.5,
  shadowSoftness: 3.8,
  shadowOffset: 1.5,
  shadowFlush: true,
};

/**
 * coss ui–inspired NumberField built on @ui-sdk/react/number-input with Liquid Glass material.
 * Features joined [- | value | +] capsule stepper, optional scrubbable label,
 * keyboard arrow stepping, and crisp tabular numerals.
 */
export function NumberField({
  value,
  onChange,
  min = 0,
  max = 9999,
  step = 1,
  label,
  suffix,
  ariaLabel,
  disabled = false,
  inPopover = false,
  className = "",
}: NumberFieldProps) {
  return (
    <NumberInput
      value={value}
      min={min}
      max={max}
      step={step}
      disabled={disabled}
      onValueChange={(next) => {
        if (typeof next === "number" && Number.isFinite(next)) {
          onChange(Math.max(min, Math.min(max, next)));
        }
      }}
      className={`flex flex-col gap-1 ${className}`}
    >
      {label && (
        <NumberInputScrubArea
          pixelsPerStep={4}
          className="inline-flex cursor-ew-resize items-center justify-between select-none"
        >
          <span className="text-[11px] font-normal text-neutral-500 dark:text-neutral-400">
            {label}
          </span>
        </NumberInputScrubArea>
      )}
      <NumberInputGroup
        data-glass-host={inPopover ? undefined : ""}
        className={`relative flex h-8 w-full items-center rounded-full border border-black/10 text-neutral-900 transition-shadow focus-within:ring-2 focus-within:ring-blue-500/25 dark:border-white/15 dark:text-white ${
          inPopover
            ? "bg-white/75 shadow-[inset_0_1px_0_rgba(255,255,255,0.7),0_1px_2px_rgba(0,0,0,0.05)] backdrop-blur-md dark:bg-white/[0.1]"
            : "bg-white/75 shadow-sm backdrop-blur-md dark:bg-neutral-900/70 data-[glass-tone=dark]:text-white data-[glass-tone=light]:text-neutral-900"
        }`}
      >
        {!inPopover && (
          <GlassLayer
            material="clear"
            tint={0.76}
            blur={3.5}
            swell={false}
            droplet="none"
            optics={FIELD_OPTICS}
          />
        )}

        <NumberInputDecrement
          aria-label={ariaLabel ? `减少${ariaLabel}` : "减少"}
          className="relative z-[1] flex h-full w-7 shrink-0 cursor-pointer items-center justify-center rounded-l-full text-current/60 transition-colors hover:bg-black/[0.05] hover:text-current active:bg-black/[0.09] disabled:cursor-not-allowed disabled:opacity-35 dark:hover:bg-white/[0.08]"
        >
          <Minus className="h-3 w-3" strokeWidth={1.75} />
        </NumberInputDecrement>

        <div className="relative z-[1] flex min-w-0 flex-1 items-center justify-center">
          <NumberInputControl
            aria-label={ariaLabel || label || "数值"}
            className="h-full w-full min-w-0 bg-transparent px-1 text-center font-mono text-xs font-normal text-current tabular-nums outline-none"
          />
          {suffix && (
            <span className="pointer-events-none pr-1.5 font-mono text-[10px] opacity-55">
              {suffix}
            </span>
          )}
        </div>

        <NumberInputIncrement
          aria-label={ariaLabel ? `增加${ariaLabel}` : "增加"}
          className="relative z-[1] flex h-full w-7 shrink-0 cursor-pointer items-center justify-center rounded-r-full text-current/60 transition-colors hover:bg-black/[0.05] hover:text-current active:bg-black/[0.09] disabled:cursor-not-allowed disabled:opacity-35 dark:hover:bg-white/[0.08]"
        >
          <Plus className="h-3 w-3" strokeWidth={1.75} />
        </NumberInputIncrement>
      </NumberInputGroup>
    </NumberInput>
  );
}
