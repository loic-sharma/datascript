// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CellDiagnostic, CellSuggestion } from "../../../runtime/types.ts";
import { DiagnosticCard } from "../DiagnosticCard.tsx";
import { computeSuggestionPreview } from "../diagnosticHelpers.ts";

let originalClipboard: Clipboard | undefined;

beforeEach(() => {
  originalClipboard = navigator.clipboard;
});

afterEach(() => {
  cleanup();
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: originalClipboard,
  });
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function makeDiagnostic(): CellDiagnostic {
  return {
    code: "DS1001",
    severity: "error",
    message: "unknown column `amout`",
    cellIndex: 0,
    primary: {
      span: {
        cellIndex: 0,
        start: 27,
        end: 32,
        line: 1,
        column: 28,
        endLine: 1,
        endColumn: 33,
      },
      message: "no column named `amout` here",
    },
    secondary: [
      {
        span: {
          cellIndex: 1,
          start: 4,
          end: 10,
          line: 1,
          column: 5,
          endLine: 1,
          endColumn: 11,
        },
        message: "first defined here",
      },
    ],
    help: [
      {
        message: "did you mean `amount`?",
        suggestion: {
          applicability: "machine-applicable",
          edits: [
            {
              span: {
                cellIndex: 0,
                start: 27,
                end: 32,
                line: 1,
                column: 28,
                endLine: 1,
                endColumn: 33,
              },
              replacement: "amount",
            },
          ],
        },
      },
    ],
    notes: ["columns available: amount"],
  };
}

describe("DiagnosticCard (M4-40)", () => {
  it("copies formatted diagnostic text with temporary 'Copied' feedback and degrades silently on clipboard rejection", async () => {
    vi.useFakeTimers();
    const writeText = vi
      .fn<(text: string) => Promise<void>>()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("Clipboard permission denied"));
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const cellText = "from 'orders.csv' | where amout > 10";
    render(
      <DiagnosticCard
        diagnostic={makeDiagnostic()}
        cellText={cellText}
        cellIndex={0}
        isNotebook
      />,
    );

    const copyBtn = screen.getByTestId("copy-diagnostic-button");
    expect(copyBtn.textContent).toBe("Copy");

    // 1. Successful copy flips button text to "Copied" and resets after 1.5s.
    await act(async () => {
      fireEvent.click(copyBtn);
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText.mock.calls[0]![0]).toContain("error[DS1001]: unknown column `amout`");
    expect(copyBtn.textContent).toBe("Copied");

    act(() => {
      vi.advanceTimersByTime(1_500);
    });
    expect(copyBtn.textContent).toBe("Copy");

    // 2. Rejected clipboard promise fails silently without flipping to "Copied".
    await act(async () => {
      fireEvent.click(copyBtn);
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(copyBtn.textContent).toBe("Copy");
  });

  it("honors canJump independently of canApplyFix and shows disabledJumpHint when disabled", () => {
    const onJumpToSpan = vi.fn();
    const onApplyFix = vi.fn();
    const cellText = "from 'orders.csv' | where amout > 10";
    const diag = makeDiagnostic();

    // canJump=false disables jump link even when canApplyFix=true.
    const { rerender } = render(
      <DiagnosticCard
        diagnostic={diag}
        cellText={cellText}
        cellIndex={0}
        canApplyFix
        canJump={false}
        disabledJumpHint="Stale result — re-run to jump"
        onApplyFix={onApplyFix}
        onJumpToSpan={onJumpToSpan}
      />,
    );

    const jumpBtn = screen.getByTestId("diagnostic-jump-link") as HTMLButtonElement;
    expect(jumpBtn.disabled).toBe(true);
    expect(jumpBtn.title).toBe("Stale result — re-run to jump");
    fireEvent.click(jumpBtn);
    expect(onJumpToSpan).not.toHaveBeenCalled();

    // canJump=true enables jump link even when canApplyFix=false.
    rerender(
      <DiagnosticCard
        diagnostic={diag}
        cellText={cellText}
        cellIndex={0}
        canApplyFix={false}
        canJump
        onApplyFix={onApplyFix}
        onJumpToSpan={onJumpToSpan}
      />,
    );

    const applyBtn = screen.getByTestId("apply-fix-button") as HTMLButtonElement;
    expect(applyBtn.disabled).toBe(true);
    expect(jumpBtn.disabled).toBe(false);
    expect(jumpBtn.title).toBe("");
    fireEvent.click(jumpBtn);
    expect(onJumpToSpan).toHaveBeenCalledWith(diag.secondary[0]!.span);
  });
});

describe("computeSuggestionPreview bounds (M4-40)", () => {
  const makeSuggestion = (
    edits: CellSuggestion["edits"],
  ): CellSuggestion => ({
    applicability: "machine-applicable",
    edits,
  });

  const makeSpan = (cellIndex: number, start: number, end: number) => ({
    cellIndex,
    start,
    end,
    line: 1,
    column: start + 1,
    endLine: 1,
    endColumn: end + 1,
  });

  it("clamps out-of-range offsets and accepts up to 48-char single-line edits", () => {
    const exact48 = "a".repeat(48);
    expect(
      computeSuggestionPreview(
        exact48,
        0,
        makeSuggestion([{ span: makeSpan(0, 0, 48), replacement: "b".repeat(48) }]),
      ),
    ).toEqual({ deleted: exact48, inserted: "b".repeat(48) });

    // Out-of-bounds negative start / oversized end clamp cleanly to [0, cellText.length].
    expect(
      computeSuggestionPreview(
        "amout",
        0,
        makeSuggestion([{ span: makeSpan(0, -10, 999), replacement: "amount" }]),
      ),
    ).toEqual({ deleted: "amout", inserted: "amount" });
  });

  it("returns null for empty/multi-edit, cross-cell, multiline, and >48-char suggestions", () => {
    // 0 edits and 2 edits
    expect(computeSuggestionPreview("abc", 0, makeSuggestion([]))).toBeNull();
    expect(
      computeSuggestionPreview(
        "abc",
        0,
        makeSuggestion([
          { span: makeSpan(0, 0, 1), replacement: "x" },
          { span: makeSpan(0, 2, 3), replacement: "y" },
        ]),
      ),
    ).toBeNull();

    // Wrong cellIndex
    expect(
      computeSuggestionPreview(
        "abc",
        0,
        makeSuggestion([{ span: makeSpan(1, 0, 1), replacement: "x" }]),
      ),
    ).toBeNull();

    // Multiline deleted or inserted text
    expect(
      computeSuggestionPreview(
        "a\nb",
        0,
        makeSuggestion([{ span: makeSpan(0, 0, 3), replacement: "x" }]),
      ),
    ).toBeNull();
    expect(
      computeSuggestionPreview(
        "abc",
        0,
        makeSuggestion([{ span: makeSpan(0, 0, 3), replacement: "x\ny" }]),
      ),
    ).toBeNull();

    // >48 chars deleted or inserted
    expect(
      computeSuggestionPreview(
        "a".repeat(49),
        0,
        makeSuggestion([{ span: makeSpan(0, 0, 49), replacement: "x" }]),
      ),
    ).toBeNull();
    expect(
      computeSuggestionPreview(
        "abc",
        0,
        makeSuggestion([{ span: makeSpan(0, 0, 3), replacement: "x".repeat(49) }]),
      ),
    ).toBeNull();
  });
});
