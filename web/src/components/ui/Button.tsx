import { Loader2 } from "lucide-react";
import {
  forwardRef,
  type ButtonHTMLAttributes,
  type MouseEvent,
  type ReactNode,
} from "react";
import { cn } from "./cn.ts";
import { Icon } from "./FileIcon.tsx";

export type ButtonVariant = "secondary" | "ghost" | "primary";
export type ButtonSize = "md" | "sm";
export type ButtonTone = "default" | "danger";
export type InteractivePreviewState = "hover" | "focus" | "active";

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  /**
   * Visual variant:
   * - `secondary` (default): bordered control on `--surface-raised`
   * - `ghost`: borderless action in toolbars and headers
   * - `primary`: solid accent fill — **dialogs only**, at most one per dialog (DESIGN.md §6)
   */
  variant?: ButtonVariant;
  /** `md` = 28px (default); `sm` = 24px (banners, inline actions, dialogs). */
  size?: ButtonSize;
  /** `danger` styles secondary/ghost destructive actions with `--error` text (never solid red). */
  tone?: ButtonTone;
  /** Shows a spinning loader and blocks clicks while an action is in flight. */
  loading?: boolean;
  /** Leading 12px/16px icon slot. */
  leadingIcon?: ReactNode;
  /** Trailing slot (e.g. a `↵` keycap inside a dialog primary action). */
  trailing?: ReactNode;
  /** Dev-gallery helper to lock a visual state without CSS pseudo-classes. */
  previewState?: InteractivePreviewState;
}

const SIZE_CLASSES: Record<ButtonSize, string> = {
  md: "h-7 px-3 text-[13px] leading-5 gap-2",
  sm: "h-6 px-2 text-[12px] leading-4 gap-1.5",
};

function variantClasses(
  variant: ButtonVariant,
  isDanger: boolean,
  isDisabled: boolean,
  isLoading: boolean,
): string {
  if (isDisabled) {
    switch (variant) {
      case "primary":
        return "bg-fill-selected text-text-disabled border-transparent";
      case "secondary":
        return "bg-transparent text-text-disabled border-border-subtle";
      case "ghost":
        return "bg-transparent text-text-disabled border-transparent";
    }
  }

  if (isLoading) {
    switch (variant) {
      case "primary":
        return "bg-accent-strong/85 text-text-on-accent border-transparent";
      case "secondary":
        return cn(
          "bg-surface-raised border-border-default",
          isDanger ? "text-error" : "text-text-secondary",
        );
      case "ghost":
        return cn(
          "bg-transparent border-transparent",
          isDanger ? "text-error" : "text-text-secondary",
        );
    }
  }

  switch (variant) {
    case "primary":
      return cn(
        "bg-accent-strong text-text-on-accent border-transparent",
        "hover:bg-accent-hover data-[preview=hover]:bg-accent-hover",
        "active:bg-accent-strong active:brightness-[0.86] data-[preview=active]:bg-accent-strong data-[preview=active]:brightness-[0.86]",
      );
    case "secondary":
      return cn(
        "bg-surface-raised border-border-default",
        isDanger ? "text-error" : "text-text-primary",
        "hover:bg-surface-overlay hover:border-border-strong data-[preview=hover]:bg-surface-overlay data-[preview=hover]:border-border-strong",
        "active:bg-fill-pressed active:border-border-strong data-[preview=active]:bg-fill-pressed data-[preview=active]:border-border-strong",
      );
    case "ghost":
      return cn(
        "bg-transparent border-transparent",
        isDanger
          ? "text-error"
          : "text-text-secondary hover:text-text-primary active:text-text-primary data-[preview=hover]:text-text-primary data-[preview=active]:text-text-primary",
        "hover:bg-fill-hover data-[preview=hover]:bg-fill-hover",
        "active:bg-fill-pressed data-[preview=active]:bg-fill-pressed",
      );
  }
}

/**
 * Standard push button on the 4px spacing grid (`28px` default, `24px` small).
 */
export const Button = forwardRef<HTMLButtonElement, ButtonProps>(
  function Button(
    {
      variant = "secondary",
      size = "md",
      tone = "default",
      loading = false,
      leadingIcon,
      trailing,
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
    const isDanger = tone === "danger" && variant !== "primary";

    const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
      if (disabled || loading) {
        event.preventDefault();
        return;
      }
      onClick?.(event);
    };

    return (
      <button
        ref={ref}
        type={type}
        disabled={disabled}
        aria-disabled={disabled || loading || undefined}
        aria-busy={loading || undefined}
        data-preview={previewState}
        onClick={handleClick}
        className={cn(
          "inline-flex items-center justify-center rounded-sm border font-medium whitespace-nowrap select-none cursor-default",
          "transition-[background-color,border-color,color] duration-100 ease-ds",
          "focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-1",
          previewState === "focus" && "ds-focus-ring",
          SIZE_CLASSES[size],
          variantClasses(variant, isDanger, disabled, loading),
          className,
        )}
        {...rest}
      >
        {loading ? (
          <Icon icon={Loader2} size={12} className="ds-spin" />
        ) : (
          leadingIcon
        )}
        {children}
        {trailing}
      </button>
    );
  },
);
