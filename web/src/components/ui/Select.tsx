import * as SelectPrimitive from "@radix-ui/react-select";
import { Check, ChevronDown } from "lucide-react";
import {
  forwardRef,
  type ComponentPropsWithoutRef,
  type ReactNode,
} from "react";
import { cn } from "./cn.ts";
import { Icon } from "./FileIcon.tsx";

export type SelectSize = "md" | "sm";
export type SelectPreviewState = "hover" | "focus" | "active";

export const Select = SelectPrimitive.Root;
export const SelectGroup = SelectPrimitive.Group;
export const SelectValue = SelectPrimitive.Value;

export interface SelectTriggerProps
  extends ComponentPropsWithoutRef<typeof SelectPrimitive.Trigger> {
  /** `md` = 28px (default); `sm` = 24px. */
  size?: SelectSize;
  /** Render selected value in monospace (e.g. folder paths in Save Scratchpad). */
  mono?: boolean;
  /** Optional leading 12px/16px monochrome icon (e.g. Sort icon in profiler). */
  leadingIcon?: ReactNode;
  /** Error state: renders `--error` border. */
  error?: boolean;
  /** Dev-gallery helper to lock hover/focus/active styling statically. */
  previewState?: SelectPreviewState;
}

/**
 * Radix Select trigger button styled on `--surface-base` with hairline border and 2px accent
 * focus ring matching `TextInput` (DESIGN.md §4, §6, D-070).
 */
export const SelectTrigger = forwardRef<HTMLButtonElement, SelectTriggerProps>(
  function SelectTrigger(
    {
      size = "md",
      mono = false,
      leadingIcon,
      error = false,
      previewState,
      disabled,
      className,
      children,
      ...rest
    },
    ref,
  ) {
    return (
      <SelectPrimitive.Trigger
        ref={ref}
        disabled={disabled}
        data-preview={previewState}
        data-error={error || undefined}
        className={cn(
          "inline-flex items-center justify-between gap-2 px-2 rounded-sm border bg-surface-base text-text-primary select-none cursor-default whitespace-nowrap",
          "transition-[border-color,box-shadow,background-color] duration-100 ease-ds",
          "data-[placeholder]:text-text-tertiary",
          "focus-visible:outline-none",
          size === "sm" ? "h-6" : "h-7",
          mono
            ? "font-mono text-[12px] leading-4"
            : "font-sans text-[13px] leading-5",
          disabled
            ? "bg-transparent border-border-subtle text-text-disabled cursor-default"
            : error
              ? "border-error focus-visible:border-error focus-visible:shadow-[0_0_0_1px_var(--error)]"
              : cn(
                  "border-border-default",
                  "hover:border-border-strong data-[preview=hover]:border-border-strong",
                  "focus-visible:border-accent focus-visible:shadow-[0_0_0_1px_var(--accent)]",
                  "data-[state=open]:border-accent data-[state=open]:shadow-[0_0_0_1px_var(--accent)]",
                  (previewState === "focus" || previewState === "active") &&
                    "ds-focus-input",
                ),
          className,
        )}
        {...rest}
      >
        <span className="inline-flex items-center gap-1.5 min-w-0 truncate">
          {leadingIcon && (
            <span
              className={cn(
                "inline-flex items-center shrink-0",
                disabled ? "text-text-disabled" : "text-text-tertiary",
              )}
            >
              {leadingIcon}
            </span>
          )}
          <span className="min-w-0 truncate">{children}</span>
        </span>
        <SelectPrimitive.Icon asChild>
          <Icon
            icon={ChevronDown}
            size={12}
            className={disabled ? "text-text-disabled" : "text-text-tertiary"}
          />
        </SelectPrimitive.Icon>
      </SelectPrimitive.Trigger>
    );
  },
);

export interface SelectContentProps
  extends ComponentPropsWithoutRef<typeof SelectPrimitive.Content> {
  /** Match trigger width when `position="popper"` (default true). */
  matchTriggerWidth?: boolean;
}

/**
 * Radix Select dropdown surface on `--surface-overlay` with `--shadow-overlay` (D-070).
 */
export const SelectContent = forwardRef<HTMLDivElement, SelectContentProps>(
  function SelectContent(
    {
      children,
      position = "popper",
      sideOffset = 4,
      matchTriggerWidth = true,
      className,
      ...rest
    },
    ref,
  ) {
    return (
      <SelectPrimitive.Portal>
        <SelectPrimitive.Content
          ref={ref}
          position={position}
          sideOffset={sideOffset}
          className={cn(
            "z-50 min-w-[160px] flex flex-col max-h-[min(260px,var(--radix-select-content-available-height))] overflow-hidden rounded-lg border border-border-default bg-surface-overlay shadow-overlay outline-none",
            position === "popper" &&
              matchTriggerWidth &&
              "min-w-[var(--radix-select-trigger-width)]",
            className,
          )}
          {...rest}
        >
          <SelectPrimitive.Viewport className="p-1 overflow-y-auto">
            {children}
          </SelectPrimitive.Viewport>
        </SelectPrimitive.Content>
      </SelectPrimitive.Portal>
    );
  },
);

export interface SelectItemProps
  extends ComponentPropsWithoutRef<typeof SelectPrimitive.Item> {
  /** Render item text in monospace (e.g. folder paths). */
  mono?: boolean;
  /** Optional trailing dim hint (steps up to `--text-secondary` when highlighted). */
  hint?: ReactNode;
}

/**
 * 28px interactive option inside `SelectContent`.
 * Note: Radix Select requires every item `value` to be a non-empty string.
 */
export const SelectItem = forwardRef<HTMLDivElement, SelectItemProps>(
  function SelectItem(
    { children, mono = false, hint, disabled, className, ...rest },
    ref,
  ) {
    return (
      <SelectPrimitive.Item
        ref={ref}
        disabled={disabled}
        className={cn(
          "relative h-7 pl-2 pr-7 flex items-center gap-2 rounded-sm outline-none select-none cursor-default",
          "data-[highlighted]:bg-fill-selected",
          mono
            ? "font-mono text-[12px] leading-4"
            : "font-sans text-[13px] leading-5",
          disabled
            ? "text-text-disabled pointer-events-none"
            : "text-text-primary",
          className,
        )}
        {...rest}
      >
        <SelectPrimitive.ItemText>
          <span className="truncate">{children}</span>
        </SelectPrimitive.ItemText>
        {hint !== undefined && (
          <span
            data-dim="true"
            className={cn(
              "ml-auto text-[11px] leading-4 shrink-0",
              disabled ? "text-text-disabled" : "text-text-tertiary",
            )}
          >
            {hint}
          </span>
        )}
        <SelectPrimitive.ItemIndicator className="absolute right-2 inline-flex items-center text-text-secondary">
          <Icon icon={Check} size={12} />
        </SelectPrimitive.ItemIndicator>
      </SelectPrimitive.Item>
    );
  },
);

export function SelectLabel({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <SelectPrimitive.Label
      className={cn(
        "px-2 py-1 font-sans text-[11px] font-semibold leading-4 tracking-[0.06em] uppercase text-text-tertiary select-none",
        className,
      )}
    >
      {children}
    </SelectPrimitive.Label>
  );
}

export function SelectSeparator({ className }: { className?: string }) {
  return (
    <SelectPrimitive.Separator
      className={cn("h-px my-1 -mx-1 bg-border-subtle", className)}
    />
  );
}
