import { Tooltip, TooltipContent, TooltipTrigger } from "@ui-sdk/react/tooltip";
import type { ReactNode } from "react";

interface AppTooltipProps {
  content: ReactNode;
  side?: "top" | "bottom" | "left" | "right";
  children: ReactNode;
  className?: string;
}

/**
 * coss ui–inspired instant Tooltip built on @ui-sdk/react/tooltip.
 * Uses `render={<span />}` so it safely wraps any button, GlassButton, or disabled control
 * without ever nesting interactive `<button>` elements.
 */
export function AppTooltip({
  content,
  side = "top",
  children,
  className = "",
}: AppTooltipProps) {
  return (
    <Tooltip delay={180} closeDelay={40}>
      <TooltipTrigger
        render={<span className={`inline-flex ${className}`} />}
      >
        {children}
      </TooltipTrigger>
      <TooltipContent
        side={side}
        sideOffset={6}
        className="pointer-events-none z-[90] max-w-[240px] rounded-lg border border-black/10 bg-neutral-900/95 px-2.5 py-1.5 text-[11px] font-normal leading-snug text-white shadow-lg backdrop-blur-md dark:border-white/12 dark:bg-neutral-100/95 dark:text-neutral-900"
      >
        {content}
      </TooltipContent>
    </Tooltip>
  );
}
