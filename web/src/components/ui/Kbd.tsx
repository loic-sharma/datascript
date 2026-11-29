import type { ReactNode } from "react";
import { cn } from "./cn.ts";

export interface KbdProps {
  children: ReactNode;
  /** Use inside primary accent buttons (dialogs only) where `--text-on-accent` applies. */
  inverted?: boolean;
  className?: string;
}

/**
 * Single keycap hint (e.g. `⌘↵`, `⎋`, `Ctrl`), 18px high with a 2px bottom edge (DESIGN.md §4).
 */
export function Kbd({ children, inverted = false, className }: KbdProps) {
  return (
    <kbd
      className={cn(
        "inline-flex min-w-[18px] h-[18px] px-1 items-center justify-center rounded-sm border border-b-2 font-sans text-[11px] font-medium leading-4 select-none",
        inverted
          ? "bg-transparent text-text-on-accent border-text-on-accent/40"
          : "bg-surface-raised text-text-secondary border-border-default",
        className,
      )}
    >
      {children}
    </kbd>
  );
}

export interface KbdGroupProps {
  /** Keycap labels rendered side-by-side with a 2px gap. */
  keys: readonly string[];
  inverted?: boolean;
  className?: string;
}

/**
 * Sequence of keycaps for multi-key shortcuts (e.g. `["⇧", "⌘", "B"]`).
 */
export function KbdGroup({ keys, inverted = false, className }: KbdGroupProps) {
  return (
    <span className={cn("inline-flex items-center gap-[2px]", className)}>
      {keys.map((key, idx) => (
        <Kbd key={`${key}-${idx}`} inverted={inverted}>
          {key}
        </Kbd>
      ))}
    </span>
  );
}

export interface KeyHintProps {
  /** Single keycap string (`"⌘↵"`) or key array (`["⇧", "⌘", "B"]`). */
  shortcut: string | readonly string[];
  label: string;
  className?: string;
}

/**
 * Inline keyboard hint pairing keycap(s) with a short action label (empty states, footers).
 */
export function KeyHint({ shortcut, label, className }: KeyHintProps) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 text-[12px] leading-4 text-text-tertiary whitespace-nowrap",
        className,
      )}
    >
      {Array.isArray(shortcut) ? (
        <KbdGroup keys={shortcut} />
      ) : (
        <Kbd>{shortcut}</Kbd>
      )}
      <span>{label}</span>
    </span>
  );
}
