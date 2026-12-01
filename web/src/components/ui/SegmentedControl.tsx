import {
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import type { InteractivePreviewState } from "./Button.tsx";
import { cn } from "./cn.ts";

export interface SegmentedOption<T extends string = string> {
  readonly value: T;
  readonly label: string;
  /** Optional leading 12px monochrome icon (e.g. `<Icon icon={ChartLine} size={12} />`). */
  readonly icon?: ReactNode;
  readonly disabled?: boolean;
  readonly "data-testid"?: string;
}

export interface SegmentedControlProps<T extends string = string> {
  /** Required accessible label describing the option group (e.g. `"Output view"`). */
  readonly "aria-label": string;
  readonly options: readonly SegmentedOption<T>[];
  readonly value: T;
  readonly onValueChange: (value: T) => void;
  readonly disabled?: boolean;
  /** Dev-gallery helper to lock a visual state on the first unselected segment. */
  readonly previewState?: InteractivePreviewState;
  readonly className?: string;
  readonly "data-testid"?: string;
}

/**
 * Joined 24px segmented toggle matching `docs/design/mock/index.html` (`.seg`) and
 * `DESIGN.md §4` (first consumer: Chart | Table output toggle in M4-03).
 */
export function SegmentedControl<T extends string = string>({
  "aria-label": ariaLabel,
  options,
  value,
  onValueChange,
  disabled = false,
  previewState,
  className,
  "data-testid": testId,
}: SegmentedControlProps<T>) {
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const firstUnselectedIdx = options.findIndex((o) => o.value !== value);
  const selectedEnabledIdx = options.findIndex(
    (o) => o.value === value && !disabled && !o.disabled,
  );
  const firstEnabledIdx = options.findIndex((o) => !disabled && !o.disabled);
  const rovingTabIndex =
    selectedEnabledIdx >= 0 ? selectedEnabledIdx : firstEnabledIdx;

  const moveSelection = (currentIndex: number, delta: -1 | 1 | "home" | "end") => {
    const enabledIndices = options
      .map((opt, idx) => (disabled || opt.disabled ? -1 : idx))
      .filter((idx) => idx >= 0);
    if (enabledIndices.length === 0) {
      return;
    }

    let targetIndex: number;
    if (delta === "home") {
      targetIndex = enabledIndices[0]!;
    } else if (delta === "end") {
      targetIndex = enabledIndices[enabledIndices.length - 1]!;
    } else {
      const pos = enabledIndices.indexOf(currentIndex);
      if (pos === -1) {
        targetIndex = enabledIndices[0]!;
      } else {
        targetIndex =
          enabledIndices[
            (pos + delta + enabledIndices.length) % enabledIndices.length
          ]!;
      }
    }

    const targetOpt = options[targetIndex];
    if (targetOpt && targetOpt.value !== value) {
      onValueChange(targetOpt.value);
    }
    buttonRefs.current[targetIndex]?.focus();
  };

  const handleKeyDown = (
    event: ReactKeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => {
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      moveSelection(index, -1);
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      moveSelection(index, 1);
    } else if (event.key === "Home") {
      event.preventDefault();
      moveSelection(index, "home");
    } else if (event.key === "End") {
      event.preventDefault();
      moveSelection(index, "end");
    }
  };

  return (
    <div
      role="group"
      aria-label={ariaLabel}
      aria-disabled={disabled || undefined}
      data-testid={testId}
      className={cn(
        "inline-flex items-center p-[1px] gap-[1px] rounded-sm border bg-surface-base select-none",
        disabled ? "border-border-subtle" : "border-border-default",
        className,
      )}
    >
      {options.map((opt, index) => {
        const isSelected = opt.value === value;
        const isDisabled = disabled || Boolean(opt.disabled);
        const itemPreview =
          previewState && index === firstUnselectedIdx
            ? previewState
            : undefined;

        return (
          <button
            key={opt.value}
            ref={(el) => {
              buttonRefs.current[index] = el;
            }}
            type="button"
            disabled={isDisabled}
            tabIndex={isDisabled ? undefined : index === rovingTabIndex ? 0 : -1}
            aria-pressed={isSelected}
            data-testid={opt["data-testid"]}
            data-value={opt.value}
            data-preview={itemPreview}
            onClick={() => {
              if (!isDisabled && !isSelected) {
                onValueChange(opt.value);
              }
            }}
            onKeyDown={(e) => handleKeyDown(e, index)}
            className={cn(
              "h-5 px-2 border-0 rounded-[3px] inline-flex items-center justify-center gap-1 font-sans text-[12px] leading-4 whitespace-nowrap transition-[background-color,color] duration-100 ease-ds",
              "focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-0",
              itemPreview === "focus" && "ds-focus-ring-tight",
              isDisabled
                ? isSelected
                  ? "bg-fill-hover text-text-disabled cursor-default"
                  : "bg-transparent text-text-disabled cursor-default"
                : isSelected
                  ? "bg-fill-selected text-text-primary font-medium cursor-default"
                  : cn(
                      "bg-transparent text-text-tertiary cursor-pointer",
                      "hover:bg-fill-hover hover:text-text-primary data-[preview=hover]:bg-fill-hover data-[preview=hover]:text-text-primary",
                      "active:bg-fill-pressed active:text-text-primary data-[preview=active]:bg-fill-pressed data-[preview=active]:text-text-primary",
                    ),
            )}
          >
            {opt.icon}
            <span>{opt.label}</span>
          </button>
        );
      })}
    </div>
  );
}
