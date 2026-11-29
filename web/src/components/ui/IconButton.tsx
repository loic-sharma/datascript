import { Loader2 } from "lucide-react";
import {
  forwardRef,
  type ButtonHTMLAttributes,
  type MouseEvent,
} from "react";
import type { InteractivePreviewState } from "./Button.tsx";
import { cn } from "./cn.ts";
import { Icon } from "./FileIcon.tsx";

export type IconButtonSize = "xs" | "sm" | "md";
export type IconButtonVariant = "ghost" | "run";

export interface IconButtonProps
  extends ButtonHTMLAttributes<HTMLButtonElement> {
  /** Required accessible name for icon-only controls. */
  "aria-label": string;
  /** `xs` = 20px (inline input clear / tab close), `sm` = 24px (default), `md` = 28px (pane headers). */
  size?: IconButtonSize;
  /** `ghost` (default) or `run` (cell Run/Stop button with accent active state). */
  variant?: IconButtonVariant;
  /** Highlighted toggle state (`aria-pressed="true"`). */
  pressed?: boolean;
  /** For `variant="run"`, highlights the button in the focused/running accent state. */
  accented?: boolean;
  /** Shows a spinning loader and blocks clicks while busy. */
  loading?: boolean;
  /** Dev-gallery helper to lock a visual state without CSS pseudo-classes. */
  previewState?: InteractivePreviewState;
}

const SIZE_CLASSES: Record<IconButtonSize, string> = {
  xs: "w-5 h-5",
  sm: "w-6 h-6",
  md: "w-7 h-7",
};

/**
 * Square icon-only button (`20px` xs, `24px` default, `28px` medium) with monochrome `currentColor` icon.
 */
export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(
  function IconButton(
    {
      size = "sm",
      variant = "ghost",
      pressed,
      accented = false,
      loading = false,
      previewState,
      disabled = false,
      type = "button",
      onClick,
      className,
      children,
      ...rest
    },
    ref,
  ) {
    const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
      if (disabled || loading) {
        event.preventDefault();
        return;
      }
      onClick?.(event);
    };

    let stateClasses: string;
    if (disabled) {
      stateClasses =
        variant === "run"
          ? "border border-transparent bg-transparent text-text-disabled"
          : "border-0 bg-transparent text-text-disabled";
    } else if (loading) {
      stateClasses =
        variant === "run"
          ? accented
            ? "border border-accent bg-accent-fill text-accent"
            : "border border-border-default bg-transparent text-text-secondary"
          : "border-0 bg-transparent text-text-secondary";
    } else if (variant === "ghost") {
      stateClasses = cn(
        "border-0",
        pressed
          ? "bg-fill-selected text-text-primary hover:bg-fill-pressed data-[preview=hover]:bg-fill-pressed"
          : cn(
              "bg-transparent text-text-tertiary",
              "hover:bg-fill-hover hover:text-text-primary data-[preview=hover]:bg-fill-hover data-[preview=hover]:text-text-primary",
              "active:bg-fill-selected active:text-text-primary data-[preview=active]:bg-fill-selected data-[preview=active]:text-text-primary",
            ),
      );
    } else {
      stateClasses = cn(
        "border",
        accented
          ? cn(
              "border-accent bg-accent-fill text-accent",
              "hover:bg-accent-fill-strong data-[preview=hover]:bg-accent-fill-strong",
              "active:bg-accent-fill-strong active:brightness-95 data-[preview=active]:bg-accent-fill-strong data-[preview=active]:brightness-95",
            )
          : cn(
              "border-transparent bg-transparent text-text-tertiary",
              "hover:border-border-default hover:text-text-primary data-[preview=hover]:border-border-default data-[preview=hover]:text-text-primary",
              "active:bg-fill-pressed active:border-border-strong active:text-text-primary data-[preview=active]:bg-fill-pressed data-[preview=active]:border-border-strong data-[preview=active]:text-text-primary",
            ),
      );
    }

    return (
      <button
        ref={ref}
        type={type}
        disabled={disabled}
        aria-disabled={disabled || loading || undefined}
        aria-pressed={pressed}
        aria-busy={loading || undefined}
        data-preview={previewState}
        onClick={handleClick}
        className={cn(
          "inline-grid place-items-center shrink-0 rounded-sm p-0 cursor-default select-none",
          "transition-[background-color,border-color,color] duration-100 ease-ds",
          "focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-0",
          previewState === "focus" && "ds-focus-ring-tight",
          SIZE_CLASSES[size],
          stateClasses,
          className,
        )}
        {...rest}
      >
        {loading ? (
          <Icon icon={Loader2} size={12} className="ds-spin" />
        ) : (
          children
        )}
      </button>
    );
  },
);
