import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { useRef, type ReactNode } from "react";
import { cn } from "./cn.ts";
import { Kbd, KbdGroup } from "./Kbd.tsx";

export const Menu = DropdownMenu.Root;
export const MenuTrigger = DropdownMenu.Trigger;

export interface MenuContentProps {
  children: ReactNode;
  align?: "start" | "center" | "end";
  side?: "top" | "right" | "bottom" | "left";
  sideOffset?: number;
  /**
   * Called once when the menu opens and Radix focuses the menu content container (before an item
   * is focused), receiving the content element so keyboard-opened menus can focus the first item.
   */
  onOpenAutoFocus?: (contentEl: HTMLDivElement) => void;
  onCloseAutoFocus?: (event: Event) => void;
  className?: string;
  "data-testid"?: string;
}

/**
 * Radix DropdownMenu content panel on `--surface-overlay` with `--shadow-overlay` (D-070).
 */
export function MenuContent({
  children,
  align = "start",
  side = "bottom",
  sideOffset = 4,
  onOpenAutoFocus,
  onCloseAutoFocus,
  className,
  "data-testid": testId,
}: MenuContentProps) {
  const handledOpenFocusRef = useRef(false);

  return (
    <DropdownMenu.Portal>
      <DropdownMenu.Content
        ref={(el) => {
          if (el === null) {
            handledOpenFocusRef.current = false;
          }
        }}
        align={align}
        side={side}
        sideOffset={sideOffset}
        onFocus={(e) => {
          if (
            onOpenAutoFocus &&
            !handledOpenFocusRef.current &&
            e.target === e.currentTarget
          ) {
            handledOpenFocusRef.current = true;
            onOpenAutoFocus(e.currentTarget);
          }
        }}
        onCloseAutoFocus={onCloseAutoFocus}
        data-testid={testId}
        className={cn(
          "z-50 min-w-[220px] p-1 rounded-lg border border-border-default bg-surface-overlay shadow-overlay outline-none",
          className,
        )}
      >
        {children}
      </DropdownMenu.Content>
    </DropdownMenu.Portal>
  );
}

export interface MenuItemProps {
  children: ReactNode;
  icon?: ReactNode;
  /** Optional shortcut hint shown right-aligned (`"⌘↵"`, `["⇧", "↵"]`, or plain text like `"⌘⌫"`). */
  shortcut?: string | readonly string[];
  /** Render shortcut as keycaps (`true`, default) or plain dim text (`false`). */
  shortcutAsKbd?: boolean;
  /** Optional extra classes on the trailing shortcut container (e.g. `font-mono` for code hints). */
  shortcutClassName?: string;
  tone?: "default" | "danger";
  disabled?: boolean;
  onSelect?: (event: Event) => void;
  className?: string;
  "data-testid"?: string;
}

/**
 * 28px interactive menu item with hover/keyboard highlight (`--fill-selected`) and WCAG AA
 * contrast step-up for dim shortcut labels (DESIGN.md §2.3).
 */
export function MenuItem({
  children,
  icon,
  shortcut,
  shortcutAsKbd = true,
  shortcutClassName,
  tone = "default",
  disabled = false,
  onSelect,
  className,
  "data-testid": testId,
}: MenuItemProps) {
  const isDanger = tone === "danger";

  return (
    <DropdownMenu.Item
      disabled={disabled}
      onSelect={onSelect}
      data-testid={testId}
      className={cn(
        "relative h-7 px-2 flex items-center gap-2 rounded-sm text-[13px] leading-5 outline-none select-none cursor-default",
        "data-[highlighted]:bg-fill-selected",
        disabled
          ? "text-text-disabled pointer-events-none"
          : isDanger
            ? "text-error"
            : "text-text-primary",
        className,
      )}
    >
      {icon && (
        <span
          className={cn(
            "inline-flex items-center shrink-0",
            disabled
              ? "text-text-disabled"
              : isDanger
                ? "text-error"
                : "text-text-tertiary",
          )}
        >
          {icon}
        </span>
      )}
      <span className="flex-1 min-w-0 truncate">{children}</span>
      {shortcut !== undefined && (
        <span
          data-dim="true"
          className={cn(
            "ml-auto shrink-0 text-[12px] leading-4",
            disabled ? "text-text-disabled" : "text-text-tertiary",
            shortcutClassName,
          )}
        >
          {shortcutAsKbd ? (
            Array.isArray(shortcut) ? (
              <KbdGroup keys={shortcut} />
            ) : (
              <Kbd>{shortcut}</Kbd>
            )
          ) : Array.isArray(shortcut) ? (
            shortcut.join("")
          ) : (
            shortcut
          )}
        </span>
      )}
    </DropdownMenu.Item>
  );
}

/**
 * 1px hairline separator spanning the full menu width.
 */
export function MenuSeparator({ className }: { className?: string }) {
  return (
    <DropdownMenu.Separator
      className={cn("h-px my-1 -mx-1 bg-border-subtle", className)}
    />
  );
}

/**
 * Uppercase section label inside a menu.
 */
export function MenuLabel({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <DropdownMenu.Label
      className={cn(
        "px-2 py-1 font-sans text-[11px] font-semibold leading-4 tracking-[0.06em] uppercase text-text-tertiary select-none",
        className,
      )}
    >
      {children}
    </DropdownMenu.Label>
  );
}

/* ---------------------------------------------------------------------------
 * Static surface primitives (shared styling for inline gallery specimens)
 * --------------------------------------------------------------------------- */

export function MenuSurface({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      role="menu"
      className={cn(
        "w-[260px] p-1 rounded-lg border border-border-default bg-surface-overlay shadow-overlay",
        className,
      )}
    >
      {children}
    </div>
  );
}

export function MenuSurfaceItem({
  children,
  icon,
  shortcut,
  shortcutAsKbd = true,
  shortcutClassName,
  tone = "default",
  highlighted = false,
  disabled = false,
}: {
  children: ReactNode;
  icon?: ReactNode;
  shortcut?: string | readonly string[];
  shortcutAsKbd?: boolean;
  shortcutClassName?: string;
  tone?: "default" | "danger";
  highlighted?: boolean;
  disabled?: boolean;
}) {
  const isDanger = tone === "danger";
  return (
    <div
      role="menuitem"
      aria-disabled={disabled || undefined}
      data-highlighted={highlighted && !disabled ? "" : undefined}
      className={cn(
        "h-7 px-2 flex items-center gap-2 rounded-sm text-[13px] leading-5 select-none",
        highlighted && !disabled && "bg-fill-selected",
        disabled
          ? "text-text-disabled"
          : isDanger
            ? "text-error"
            : "text-text-primary",
      )}
    >
      {icon && (
        <span
          className={cn(
            "inline-flex items-center shrink-0",
            disabled
              ? "text-text-disabled"
              : isDanger
                ? "text-error"
                : "text-text-tertiary",
          )}
        >
          {icon}
        </span>
      )}
      <span className="flex-1 min-w-0 truncate">{children}</span>
      {shortcut !== undefined && (
        <span
          data-dim="true"
          className={cn(
            "ml-auto shrink-0 text-[12px] leading-4",
            disabled ? "text-text-disabled" : "text-text-tertiary",
            shortcutClassName,
          )}
        >
          {shortcutAsKbd ? (
            Array.isArray(shortcut) ? (
              <KbdGroup keys={shortcut} />
            ) : (
              <Kbd>{shortcut}</Kbd>
            )
          ) : Array.isArray(shortcut) ? (
            shortcut.join("")
          ) : (
            shortcut
          )}
        </span>
      )}
    </div>
  );
}

export function MenuSurfaceSeparator() {
  return <div role="separator" className="h-px my-1 -mx-1 bg-border-subtle" />;
}
