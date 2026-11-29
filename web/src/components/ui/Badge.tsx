import type { ReactNode } from "react";
import { cn } from "./cn.ts";

export type BadgeVariant =
  | "neutral"
  | "warning"
  | "error"
  | "success"
  | "info"
  | "accent";

export interface BadgeProps {
  variant?: BadgeVariant;
  children: ReactNode;
  className?: string;
}

const BADGE_CLASSES: Record<BadgeVariant, string> = {
  neutral: "bg-fill-selected text-text-secondary",
  warning: "bg-warning-fill text-warning",
  error: "bg-error-fill text-error",
  success: "bg-success-fill text-success",
  info: "bg-info-fill text-info",
  accent: "bg-accent-fill-strong text-text-primary",
};

/**
 * Compact 20px status pill (`Stale`, `Unsaved`, `2 errors`, `Running`, DESIGN.md §6).
 */
export function Badge({
  variant = "neutral",
  children,
  className,
}: BadgeProps) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 h-5 px-1.5 rounded-sm font-sans text-[11px] font-medium leading-4 whitespace-nowrap tabular-nums",
        BADGE_CLASSES[variant],
        className,
      )}
    >
      {children}
    </span>
  );
}

/**
 * Styled `NULL` cell badge in italic mono 11px (`--text-tertiary` on `--fill-hover`, DESIGN.md §6).
 */
export function NullBadge({ className }: { className?: string }) {
  return (
    <span
      className={cn(
        "inline-block font-mono italic text-[11px] leading-4 text-text-tertiary bg-fill-hover px-1 py-px rounded-[3px]",
        className,
      )}
    >
      NULL
    </span>
  );
}

/**
 * Monochrome column type glyph (`T`, `#`, `dt`, `ts`, `b`, `id`, `{}`, DESIGN.md §5).
 */
export function TypeGlyph({
  glyph,
  className,
}: {
  glyph: string;
  className?: string;
}) {
  return (
    <span
      data-dim="true"
      className={cn(
        "inline-block min-w-4 text-center font-mono text-[11px] font-medium leading-4 text-text-tertiary",
        className,
      )}
    >
      {glyph}
    </span>
  );
}

/**
 * Dim uppercase file extension label (`DSNB`, `PARQUET`, `CSV`, DESIGN.md §3).
 */
export function ExtLabel({
  children,
  disabled = false,
  className,
}: {
  children: ReactNode;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <span
      data-dim={disabled ? undefined : "true"}
      className={cn(
        "shrink-0 font-sans text-[10px] font-medium leading-4 tracking-[0.04em] uppercase",
        disabled ? "text-text-disabled" : "text-text-tertiary",
        className,
      )}
    >
      {children}
    </span>
  );
}
