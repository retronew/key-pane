import {
  Popover,
  PopoverContent,
  PopoverTrigger,
  type PopoverProps,
} from "@ui-sdk/react/popover";
import { useContext, type ComponentProps, type ReactNode } from "react";
import type { GlassTempo } from "@/components/liquid-glass/engine";
import {
  GlassPopupAnchor,
  GlassPopupContext,
  GlassPopupSurface,
  useGlassPopup,
} from "@/components/liquid-glass/glass-popup";

export type GrowGlassPopoverProps = PopoverProps & {
  tempo?: GlassTempo;
};

export type GrowGlassPopoverTriggerProps = {
  children?: ReactNode;
  className?: string;
} & Omit<ComponentProps<typeof PopoverTrigger>, "children" | "className" | "render">;

export type GrowGlassPopoverContentProps = {
  children?: ReactNode;
  className?: string;
  side?: "top" | "bottom" | "left" | "right";
  align?: "start" | "center" | "end";
  sideOffset?: number;
} & Omit<
  ComponentProps<typeof PopoverContent>,
  "children" | "className" | "render" | "side" | "align" | "sideOffset" | "inline"
>;

/**
 * Interactive Liquid Glass Popover powered by `GlassMenu`'s `opening: 'grow'` engine:
 * - Single-spring smooth directional pour directly from the trigger (reversible mid-flight)
 * - Zero opening white-highlight bloom (`CONTENT_GLOW` does not expand across the panel)
 * - Uses `@ui-sdk/react/popover` so embedded inputs (`NumberField`) keep normal keyboard focus
 */
export function GrowGlassPopover({
  children,
  tempo,
  ...options
}: GrowGlassPopoverProps) {
  const popup = useGlassPopup({ opening: "grow", tempo });
  return (
    <Popover {...options}>
      <GlassPopupContext.Provider value={popup}>{children}</GlassPopupContext.Provider>
    </Popover>
  );
}

export function GrowGlassPopoverTrigger({
  children,
  className = "",
  ...rest
}: GrowGlassPopoverTriggerProps) {
  const popup = useContext(GlassPopupContext);
  return (
    <PopoverTrigger
      data-glass-host=""
      className={`inline-flex h-12 shrink-0 cursor-pointer items-center justify-center gap-2 rounded-full border border-black/10 bg-white/60 px-5 text-[15px] font-medium whitespace-nowrap text-neutral-900 outline-none select-none focus-visible:ring-2 focus-visible:ring-[#3291FF] focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-40 dark:border-white/15 dark:bg-white/10 dark:text-white data-[glass-tone=dark]:text-white data-[glass-tone=light]:text-neutral-900 [&_svg]:size-4 [&_svg]:shrink-0 ${className}`}
      {...rest}
    >
      {popup && <GlassPopupAnchor popup={popup} />}
      <span className="inline-flex items-center gap-[inherit]">{children}</span>
    </PopoverTrigger>
  );
}

export function GrowGlassPopoverContent({
  children,
  className = "",
  side = "bottom",
  align = "start",
  sideOffset = 8,
  ...rest
}: GrowGlassPopoverContentProps) {
  const popup = useContext(GlassPopupContext);
  return (
    <PopoverContent
      data-glass-popup=""
      data-glass-skip=""
      side={side}
      align={align}
      sideOffset={sideOffset}
      className={`group/glass rounded-3xl p-3.5 text-[15px] text-neutral-900 outline-none data-[glass-tone=dark]:text-white data-[glass-tone=light]:text-neutral-900 ${className}`}
      {...rest}
    >
      {popup && <GlassPopupSurface popup={popup} />}
      <GlassPopupContext.Provider value={null}>
        <div data-glass-list="" className="flex flex-col gap-3">
          {children}
        </div>
      </GlassPopupContext.Provider>
    </PopoverContent>
  );
}
