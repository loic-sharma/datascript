export type SplitterOrientation = "vertical" | "horizontal";

/**
 * Clamps a pane size to `[min, max]`, rounding to whole CSS pixels.
 */
export function clampSplitterSize(
  value: number,
  min: number,
  max: number,
): number {
  const lo = Math.min(min, max);
  const hi = Math.max(min, max);
  if (!Number.isFinite(value)) {
    return lo;
  }
  return Math.round(Math.min(hi, Math.max(lo, value)));
}

export interface KeyboardResizeInput {
  key: string;
  shiftKey: boolean;
  orientation: SplitterOrientation;
  /** When true (e.g. a right-pane splitter), moving left increases the pane size. */
  inverted?: boolean;
  value: number;
  min: number;
  max: number;
  step: number;
  largeStep: number;
}

/**
 * Computes the next splitter size for a keyboard event, or `null` if the key does not resize.
 */
export function computeSplitterKeySize(
  input: KeyboardResizeInput,
): number | null {
  const { key, shiftKey, orientation, inverted = false, value, min, max, step, largeStep } =
    input;
  const deltaStep = shiftKey ? largeStep : step;
  const sign = inverted ? -1 : 1;

  if (key === "Home") {
    return clampSplitterSize(min, min, max);
  }
  if (key === "End") {
    return clampSplitterSize(max, min, max);
  }

  if (orientation === "vertical") {
    if (key === "ArrowRight") {
      return clampSplitterSize(value + sign * deltaStep, min, max);
    }
    if (key === "ArrowLeft") {
      return clampSplitterSize(value - sign * deltaStep, min, max);
    }
  } else {
    if (key === "ArrowDown") {
      return clampSplitterSize(value + sign * deltaStep, min, max);
    }
    if (key === "ArrowUp") {
      return clampSplitterSize(value - sign * deltaStep, min, max);
    }
  }

  return null;
}
