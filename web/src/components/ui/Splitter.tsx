import {
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from "react";
import { cn } from "./cn.ts";
import {
  clampSplitterSize,
  computeSplitterKeySize,
  type SplitterOrientation,
} from "./splitterMath.ts";

export type SplitterPreviewState = "hover" | "focus" | "active";

export interface SplitterProps {
  /** Required accessible name (e.g. `"Resize files sidebar"`). */
  "aria-label": string;
  /** `"vertical"` divides left/right panes (default); `"horizontal"` divides top/bottom panes. */
  orientation?: SplitterOrientation;
  /** Current size of the controlled pane in pixels. */
  value: number;
  min: number;
  max: number;
  /** Set `true` for right-aligned or bottom-aligned panes where dragging left/up enlarges them. */
  inverted?: boolean;
  /** Keyboard arrow step in pixels (default 16, on the 4px grid). */
  step?: number;
  /** Keyboard Shift+arrow step in pixels (default 64). */
  largeStep?: number;
  /** Called with the clamped next size in pixels on drag or keyboard input. */
  onResize: (nextSize: number) => void;
  /** Optional double-click / Enter reset callback (e.g. restore default 256px width). */
  onReset?: () => void;
  disabled?: boolean;
  /** Dev-gallery helper to lock hover/focus/active styling statically. */
  previewState?: SplitterPreviewState;
  className?: string;
}

/**
 * Drag-resizable, keyboard-accessible pane splitter.
 * Renders a 1px hairline border (`--border-default`) inside an 8px invisible hit target so
 * hovering or focusing never shifts layout. Lights up in `--accent` while dragging or focused.
 */
export function Splitter({
  "aria-label": ariaLabel,
  orientation = "vertical",
  value,
  min,
  max,
  inverted = false,
  step = 16,
  largeStep = 64,
  onResize,
  onReset,
  disabled = false,
  previewState,
  className,
}: SplitterProps) {
  const [dragging, setDragging] = useState(false);
  const dragStartRef = useRef<{ coord: number; size: number } | null>(null);
  const isVertical = orientation === "vertical";

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (disabled || event.button !== 0) {
      return;
    }
    event.preventDefault();
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Synthetic pointer events in tests may have no active pointerId.
    }
    dragStartRef.current = {
      coord: isVertical ? event.clientX : event.clientY,
      size: value,
    };
    setDragging(true);
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const start = dragStartRef.current;
    if (!start || disabled) {
      return;
    }
    const current = isVertical ? event.clientX : event.clientY;
    const rawDelta = current - start.coord;
    const signedDelta = inverted ? -rawDelta : rawDelta;
    const next = clampSplitterSize(start.size + signedDelta, min, max);
    if (next !== value) {
      onResize(next);
    }
  };

  const endDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (!dragStartRef.current) {
      return;
    }
    dragStartRef.current = null;
    setDragging(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (disabled) {
      return;
    }
    if (event.key === "Enter" && onReset) {
      event.preventDefault();
      onReset();
      return;
    }
    const next = computeSplitterKeySize({
      key: event.key,
      shiftKey: event.shiftKey,
      orientation,
      inverted,
      value,
      min,
      max,
      step,
      largeStep,
    });
    if (next !== null) {
      event.preventDefault();
      if (next !== value) {
        onResize(next);
      }
    }
  };

  const isActive = dragging || previewState === "active";
  const isFocused = previewState === "focus";
  const isHovered = previewState === "hover";

  return (
    <div
      role="separator"
      aria-label={ariaLabel}
      aria-orientation={orientation}
      aria-valuenow={Math.round(value)}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-disabled={disabled || undefined}
      tabIndex={disabled ? -1 : 0}
      data-dragging={isActive ? "true" : undefined}
      data-preview={previewState}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onLostPointerCapture={endDrag}
      onDoubleClick={disabled ? undefined : onReset}
      onKeyDown={handleKeyDown}
      className={cn(
        "group relative shrink-0 select-none touch-none outline-none focus-visible:outline-none",
        isVertical
          ? "w-px self-stretch"
          : "h-px w-full",
        !disabled && (isVertical ? "cursor-col-resize" : "cursor-row-resize"),
        className,
      )}
    >
      {/* Expanded 8px invisible hit zone centered on the 1px hairline (zero layout shift). */}
      <span
        aria-hidden="true"
        className={cn(
          "absolute z-10",
          isVertical ? "inset-y-0 -left-1 -right-1" : "inset-x-0 -top-1 -bottom-1",
        )}
      />

      {/* Visible hairline (expands to 2px accent bar on drag or keyboard focus without shifting layout). */}
      <span
        aria-hidden="true"
        className={cn(
          "absolute pointer-events-none transition-[background-color,width,height] duration-100 ease-ds",
          isVertical ? "inset-y-0 left-0" : "inset-x-0 top-0",
          disabled
            ? cn("bg-border-subtle", isVertical ? "w-px" : "h-px")
            : isActive || isFocused
              ? cn(
                  "bg-accent z-20",
                  isVertical ? "w-[2px] -left-[0.5px]" : "h-[2px] -top-[0.5px]",
                )
              : isHovered
                ? cn(
                    "bg-border-strong z-20",
                    isVertical ? "w-[2px] -left-[0.5px]" : "h-[2px] -top-[0.5px]",
                  )
                : cn(
                    "bg-border-default",
                    isVertical ? "w-px" : "h-px",
                    "group-hover:bg-border-strong",
                    isVertical
                      ? "group-hover:w-[2px] group-hover:-left-[0.5px] group-focus-visible:w-[2px] group-focus-visible:-left-[0.5px]"
                      : "group-hover:h-[2px] group-hover:-top-[0.5px] group-focus-visible:h-[2px] group-focus-visible:-top-[0.5px]",
                    "group-focus-visible:bg-accent group-focus-visible:z-20",
                  ),
        )}
      />
    </div>
  );
}
