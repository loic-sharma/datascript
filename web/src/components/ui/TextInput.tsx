import { Loader2, X } from "lucide-react";
import {
  forwardRef,
  useId,
  useRef,
  useState,
  type ChangeEvent,
  type InputHTMLAttributes,
  type ReactNode,
} from "react";
import { cn } from "./cn.ts";
import { Icon } from "./FileIcon.tsx";
import { IconButton } from "./IconButton.tsx";

export type TextInputSize = "md" | "sm";
export type TextInputPreviewState = "hover" | "focus" | "active";

export interface TextInputProps
  extends Omit<InputHTMLAttributes<HTMLInputElement>, "size"> {
  /** `md` = 28px (default); `sm` = 24px. */
  size?: TextInputSize;
  /** Render value in monospace (for file names, paths, filter expressions). */
  mono?: boolean;
  /** Optional leading icon (16px monochrome). */
  leadingIcon?: ReactNode;
  /** Optional trailing content (e.g. a `Kbd` hint or match count). */
  trailing?: ReactNode;
  /** Shows a 20×20 clear button when the input has a non-empty value. */
  onClear?: () => void;
  clearLabel?: string;
  /** Error state: pass `true` for red border only, or a string to render an inline error message. */
  error?: boolean | string;
  /** Shows a spinner in the trailing slot while validating or searching. */
  loading?: boolean;
  /** Dev-gallery helper to lock hover/focus styling statically. */
  previewState?: TextInputPreviewState;
  wrapperClassName?: string;
}

function hasNonEmptyValue(val: unknown): boolean {
  if (typeof val === "string") return val.length > 0;
  if (typeof val === "number") return true;
  if (Array.isArray(val)) return val.length > 0;
  return false;
}

/**
 * Single-line text input on `--surface-base` with hairline border and 2px accent focus ring
 * (`border-color` + `box-shadow`, no offset, DESIGN.md §4).
 */
export const TextInput = forwardRef<HTMLInputElement, TextInputProps>(
  function TextInput(
    {
      size = "md",
      mono = false,
      leadingIcon,
      trailing,
      onClear,
      clearLabel = "Clear input",
      error = false,
      loading = false,
      previewState,
      disabled,
      value,
      defaultValue,
      onChange,
      className,
      wrapperClassName,
      "aria-describedby": ariaDescribedBy,
      ...rest
    },
    forwardedRef,
  ) {
    const errorId = useId();
    const internalRef = useRef<HTMLInputElement | null>(null);
    const isControlled = value !== undefined;
    const [uncontrolledHasValue, setUncontrolledHasValue] = useState<boolean>(
      () => hasNonEmptyValue(defaultValue),
    );

    const hasError = Boolean(error);
    const errorMessage =
      typeof error === "string" && error.length > 0 ? error : null;
    const hasValue = isControlled
      ? hasNonEmptyValue(value)
      : uncontrolledHasValue;
    const showClear = Boolean(onClear && hasValue && !disabled && !loading);

    const describedBy =
      [ariaDescribedBy, errorMessage ? errorId : undefined]
        .filter(Boolean)
        .join(" ") || undefined;

    const setRefs = (el: HTMLInputElement | null) => {
      internalRef.current = el;
      if (typeof forwardedRef === "function") {
        forwardedRef(el);
      } else if (forwardedRef) {
        forwardedRef.current = el;
      }
    };

    const handleChange = (event: ChangeEvent<HTMLInputElement>) => {
      if (!isControlled) {
        setUncontrolledHasValue(event.currentTarget.value.length > 0);
      }
      onChange?.(event);
    };

    const handleClear = () => {
      if (!isControlled && internalRef.current) {
        const el = internalRef.current;
        const nativeValueSetter = Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          "value",
        )?.set;
        if (nativeValueSetter) {
          nativeValueSetter.call(el, "");
        } else {
          el.value = "";
        }
        setUncontrolledHasValue(false);
        el.dispatchEvent(new Event("input", { bubbles: true }));
      }
      onClear?.();
      internalRef.current?.focus();
    };

    return (
      <div className={cn("flex flex-col gap-1 min-w-0", wrapperClassName)}>
        <div
          data-preview={previewState}
          data-error={hasError || undefined}
          data-disabled={disabled || undefined}
          className={cn(
            "flex items-center gap-2 px-2 rounded-sm border bg-surface-base text-text-primary",
            "transition-[border-color,box-shadow,background-color] duration-100 ease-ds",
            size === "sm" ? "h-6" : "h-7",
            disabled
              ? "bg-transparent border-border-subtle text-text-disabled cursor-default"
              : hasError
                ? "border-error focus-within:border-error focus-within:shadow-[0_0_0_1px_var(--error)]"
                : cn(
                    "border-border-default",
                    "hover:border-border-strong data-[preview=hover]:border-border-strong",
                    "focus-within:border-accent focus-within:shadow-[0_0_0_1px_var(--accent)]",
                    (previewState === "focus" || previewState === "active") &&
                      "ds-focus-input",
                  ),
          )}
        >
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
          <input
            ref={setRefs}
            disabled={disabled}
            value={value}
            defaultValue={defaultValue}
            onChange={handleChange}
            aria-invalid={hasError || undefined}
            aria-busy={loading || undefined}
            aria-describedby={describedBy}
            className={cn(
              "flex-1 min-w-0 bg-transparent border-0 p-0 outline-none focus-visible:outline-none",
              "text-text-primary placeholder:text-text-tertiary disabled:text-text-disabled disabled:placeholder:text-text-disabled",
              mono
                ? "font-mono text-[12px] leading-4"
                : "font-sans text-[13px] leading-5",
              className,
            )}
            {...rest}
          />
          {loading && (
            <Icon
              icon={Loader2}
              size={12}
              className="ds-spin text-text-tertiary"
            />
          )}
          {showClear && (
            <IconButton
              aria-label={clearLabel}
              size="xs"
              onClick={handleClear}
            >
              <Icon icon={X} size={12} />
            </IconButton>
          )}
          {trailing}
        </div>
        {errorMessage && (
          <p
            id={errorId}
            role="alert"
            className="m-0 text-[12px] leading-4 text-error"
          >
            {errorMessage}
          </p>
        )}
      </div>
    );
  },
);
