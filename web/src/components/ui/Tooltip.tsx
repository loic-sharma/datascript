import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import type { ReactElement, ReactNode } from "react";
import { cn } from "./cn.ts";
import { Kbd, KbdGroup } from "./Kbd.tsx";

export interface TooltipProviderProps {
  /** Default 400ms delay per DESIGN.md §6. */
  delayDuration?: number;
  skipDelayDuration?: number;
  children: ReactNode;
}

/**
 * Root Radix Tooltip provider. Wrap the application root once.
 */
export function TooltipProvider({
  delayDuration = 400,
  skipDelayDuration = 200,
  children,
}: TooltipProviderProps) {
  return (
    <TooltipPrimitive.Provider
      delayDuration={delayDuration}
      skipDelayDuration={skipDelayDuration}
    >
      {children}
    </TooltipPrimitive.Provider>
  );
}

export interface TooltipSurfaceProps {
  children: ReactNode;
  shortcut?: string | readonly string[];
  className?: string;
}

/**
 * Visual pill surface shared by live Radix tooltips and static gallery previews.
 */
export function TooltipSurface({
  children,
  shortcut,
  className,
}: TooltipSurfaceProps) {
  return (
    <div
      className={cn(
        "inline-flex items-center gap-2 px-2 py-1 rounded-sm border border-border-default bg-surface-overlay text-[12px] font-normal leading-4 text-text-primary shadow-overlay whitespace-nowrap",
        className,
      )}
    >
      <span>{children}</span>
      {shortcut !== undefined &&
        (Array.isArray(shortcut) ? (
          <KbdGroup keys={shortcut} />
        ) : (
          <Kbd>{shortcut}</Kbd>
        ))}
    </div>
  );
}

export interface TooltipProps {
  /** Tooltip text or content. When empty/undefined, children render without a tooltip. */
  content?: ReactNode;
  /** Optional keyboard shortcut shown inside the tooltip (`"⌘↵"` or `["⇧", "⌘", "B"]`). */
  shortcut?: string | readonly string[];
  side?: "top" | "right" | "bottom" | "left";
  align?: "start" | "center" | "end";
  sideOffset?: number;
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  delayDuration?: number;
  children: ReactElement;
}

/**
 * Radix-backed tooltip that opens on hover (~400ms) or keyboard focus (DESIGN.md §6, D-070).
 */
export function Tooltip({
  content,
  shortcut,
  side = "top",
  align = "center",
  sideOffset = 6,
  open,
  defaultOpen,
  onOpenChange,
  delayDuration,
  children,
}: TooltipProps) {
  if (content === undefined || content === null || content === "") {
    return <>{children}</>;
  }

  return (
    <TooltipPrimitive.Root
      open={open}
      defaultOpen={defaultOpen}
      onOpenChange={onOpenChange}
      delayDuration={delayDuration}
    >
      <TooltipPrimitive.Trigger asChild>{children}</TooltipPrimitive.Trigger>
      <TooltipPrimitive.Portal>
        <TooltipPrimitive.Content
          side={side}
          align={align}
          sideOffset={sideOffset}
          className="z-50 select-none"
        >
          <TooltipSurface shortcut={shortcut}>{content}</TooltipSurface>
        </TooltipPrimitive.Content>
      </TooltipPrimitive.Portal>
    </TooltipPrimitive.Root>
  );
}
