import { ArrowRight, Check, Copy } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type {
  CellDiagnostic,
  CellLabel,
  CellSuggestion,
  CellUtf16Span,
} from "../../runtime/types.ts";
import { cn } from "../ui/cn.ts";
import { Button, Icon } from "../ui/index.ts";
import {
  computeSuggestionPreview,
  extractSnippetLines,
  formatPlainDiagnostic,
  getPrimaryMachineApplicableFix,
  parseBacktickSegments,
} from "./diagnosticHelpers.ts";

function InlineCodeText({ text }: { text: string }) {
  const segments = parseBacktickSegments(text);
  return (
    <>
      {segments.map((seg, i) =>
        seg.kind === "code" ? (
          <code
            key={i}
            className="font-mono text-[12px] leading-4 bg-fill-selected text-text-primary px-1 py-0.5 rounded-sm"
          >
            {seg.value}
          </code>
        ) : (
          <span key={i}>{seg.value}</span>
        ),
      )}
    </>
  );
}

export interface DiagnosticCardProps {
  diagnostic: CellDiagnostic;
  /** Current text of the cell (or script) this diagnostic belongs to. */
  cellText: string;
  /** 0-based index of this cell in the notebook (`0` for `.ds` scripts, `null` for unattached diagnostics). */
  cellIndex: number | null;
  /** Whether to prefix locations with `cell N ·` (true for notebooks, false for `.ds` scripts). */
  isNotebook?: boolean;
  /** Whether diagnostics match the latest document snapshot (disables Apply fix while stale). */
  canApplyFix?: boolean;
  /** Whether secondary jump links are fresh (defaults to `canApplyFix`). */
  canJump?: boolean;
  /** Optional tooltip shown on disabled secondary jump links when stale. */
  disabledJumpHint?: string;
  /** Invoked when the user clicks **Apply fix** on a machine-applicable suggestion. */
  onApplyFix?: (suggestion: CellSuggestion) => void;
  /** Invoked when the user clicks a secondary-label jump link (e.g. `DS1003` first definition). */
  onJumpToSpan?: (span: CellUtf16Span) => void;
  className?: string;
}

/**
 * Rustc / Claude-Code-style diagnostic card rendered below a DataScript cell or script editor
 * (`docs/design/DESIGN.md` §6, `docs/WEB_UI.md` §4.2).
 */
export function DiagnosticCard({
  diagnostic,
  cellText,
  cellIndex,
  isNotebook = true,
  canApplyFix = true,
  canJump,
  disabledJumpHint = "Waiting for live check to finish…",
  onApplyFix,
  onJumpToSpan,
  className,
}: DiagnosticCardProps) {
  const jumpEnabled = canJump ?? canApplyFix;
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== undefined) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const severityColorClass =
    diagnostic.severity === "error"
      ? "text-error"
      : diagnostic.severity === "warning"
        ? "text-warning"
        : "text-info";

  const snippets = diagnostic.primary
    ? extractSnippetLines(cellText, diagnostic.primary.span)
    : [];
  const gutterWidth = Math.max(
    1,
    ...snippets.map((s) => String(s.lineNumber).length),
  );
  const blankGutter = " ".repeat(gutterWidth);

  const primaryFix = getPrimaryMachineApplicableFix(diagnostic);
  const diffPreview =
    primaryFix && cellIndex !== null
      ? computeSuggestionPreview(cellText, cellIndex, primaryFix.suggestion)
      : null;

  const locationText = diagnostic.primary
    ? isNotebook
      ? `cell ${diagnostic.primary.span.cellIndex + 1} · ${diagnostic.primary.span.line}:${diagnostic.primary.span.column}`
      : `${diagnostic.primary.span.line}:${diagnostic.primary.span.column}`
    : isNotebook && diagnostic.cellIndex !== null
      ? `cell ${diagnostic.cellIndex + 1}`
      : null;

  const handleCopy = () => {
    const formatted = formatPlainDiagnostic(
      diagnostic,
      cellText,
      isNotebook && cellIndex !== null ? `cell ${cellIndex + 1}` : undefined,
      isNotebook,
    );
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(formatted).then(
        () => {
          setCopied(true);
          if (copyTimerRef.current !== undefined) {
            clearTimeout(copyTimerRef.current);
          }
          copyTimerRef.current = setTimeout(() => setCopied(false), 1_500);
        },
        () => {
          // Clipboard access denied; fail silently without crashing.
        },
      );
    }
  };

  const renderSecondaryLink = (label: CellLabel, idx: number) => {
    const isOtherCell = isNotebook && label.span.cellIndex !== cellIndex;
    const locLabel = isNotebook
      ? `cell ${label.span.cellIndex + 1} · ${label.span.line}:${label.span.column}`
      : `${label.span.line}:${label.span.column}`;
    const actionText = isOtherCell
      ? `Go to cell ${label.span.cellIndex + 1}`
      : `Line ${label.span.line}:${label.span.column}`;

    return (
      <div
        key={`${label.span.cellIndex}-${label.span.start}-${idx}`}
        className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] leading-5 font-sans text-text-secondary"
      >
        <span className="font-mono text-text-disabled select-none whitespace-pre">
          {`${blankGutter} =`}
        </span>
        {label.message && (
          <span>
            <InlineCodeText text={label.message} />
          </span>
        )}
        {onJumpToSpan ? (
          <button
            type="button"
            disabled={!jumpEnabled}
            title={!jumpEnabled ? disabledJumpHint : undefined}
            data-testid="diagnostic-jump-link"
            data-target-cell-index={label.span.cellIndex}
            onClick={(e) => {
              e.stopPropagation();
              if (!jumpEnabled) {
                return;
              }
              onJumpToSpan(label.span);
            }}
            className="group/jump inline-flex items-center gap-1 rounded-sm px-1 -mx-1 text-text-primary hover:bg-fill-hover active:bg-fill-selected transition-colors duration-100 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-transparent"
          >
            <span className="underline decoration-border-strong underline-offset-[3px] group-hover/jump:decoration-text-primary">
              {actionText}
            </span>
            <span className="font-mono text-[11px] text-text-tertiary tabular-nums">
              ({locLabel})
            </span>
            <Icon icon={ArrowRight} size={12} />
          </button>
        ) : (
          <span className="font-mono text-[11px] text-text-tertiary tabular-nums">
            ({locLabel})
          </span>
        )}
      </div>
    );
  };

  return (
    <div
      data-testid="diagnostic-card"
      data-diagnostic-code={diagnostic.code}
      data-diagnostic-severity={diagnostic.severity}
      role="region"
      aria-label={`${diagnostic.severity} ${diagnostic.code}: ${diagnostic.message}`}
      className={cn(
        "rounded-md border border-border-default bg-surface-sunken overflow-hidden",
        className,
      )}
    >
      {/* Header row: severity[code], plain message, location on right */}
      <div className="flex items-baseline gap-2 px-3 pt-2 text-[13px] leading-5">
        <span
          className={cn(
            "font-mono text-[12px] font-semibold leading-5 shrink-0",
            severityColorClass,
          )}
        >
          {diagnostic.severity}[{diagnostic.code}]
        </span>
        <span className="font-medium text-text-primary flex-1 min-w-0">
          <InlineCodeText text={diagnostic.message} />
        </span>
        {locationText && (
          <span className="font-mono text-[12px] leading-5 text-text-tertiary tabular-nums shrink-0">
            {locationText}
          </span>
        )}
      </div>

      {/* Rustc-style snippet + secondary jump links + help/notes */}
      <div className="px-3 py-2 space-y-1">
        {snippets.length > 0 && (
          <pre className="m-0 font-mono text-[12px] leading-5 overflow-x-auto text-text-primary">
            <span className="text-text-disabled select-none">
              {blankGutter} │{"\n"}
            </span>
            {snippets.map((line, i) => {
              const numStr = String(line.lineNumber).padStart(gutterWidth, " ");
              const carets =
                " ".repeat(line.caretStart) + "^".repeat(line.caretLen);
              const labelMsg =
                i === snippets.length - 1 && diagnostic.primary?.message
                  ? ` ${diagnostic.primary.message}`
                  : "";
              return (
                <span key={line.lineNumber}>
                  <span className="text-text-disabled select-none tabular-nums">
                    {numStr} │{" "}
                  </span>
                  <span>{line.source}</span>
                  {"\n"}
                  <span className="text-text-disabled select-none">
                    {blankGutter} │{" "}
                  </span>
                  <span className={severityColorClass}>
                    {carets}
                    {labelMsg}
                  </span>
                  {i < snippets.length - 1 ? "\n" : ""}
                </span>
              );
            })}
          </pre>
        )}

        {diagnostic.secondary.length > 0 && (
          <div className="space-y-0.5 pt-0.5">
            {diagnostic.secondary.map((sec, idx) =>
              renderSecondaryLink(sec, idx),
            )}
          </div>
        )}

        {diagnostic.help.length > 0 && (
          <div className="space-y-0.5 pt-0.5">
            {diagnostic.help.map((h, idx) => (
              <div
                key={idx}
                className="font-mono text-[12px] leading-5 text-text-secondary break-words"
              >
                <span className="text-text-disabled select-none whitespace-pre">
                  {`${blankGutter} = `}
                </span>
                <span className="font-semibold text-info">help:</span>{" "}
                <span className="font-sans">
                  <InlineCodeText text={h.message} />
                </span>
              </div>
            ))}
          </div>
        )}

        {diagnostic.notes.length > 0 && (
          <div className="space-y-0.5 pt-0.5">
            {diagnostic.notes.map((n, idx) => (
              <div
                key={idx}
                className="font-mono text-[12px] leading-5 text-text-tertiary break-words"
              >
                <span className="text-text-disabled select-none whitespace-pre">
                  {`${blankGutter} = `}
                </span>
                <span className="font-semibold text-text-secondary">note:</span>{" "}
                <span className="font-sans">
                  <InlineCodeText text={n} />
                </span>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Action row: Apply fix + inline diff on left, Copy on right */}
      <div className="flex items-center gap-2 px-3 py-2 border-t border-border-subtle">
        {primaryFix && onApplyFix && (
          <>
            <Button
              variant="secondary"
              size="sm"
              disabled={!canApplyFix}
              data-testid="apply-fix-button"
              leadingIcon={<Icon icon={Check} size={12} />}
              onClick={(e) => {
                e.stopPropagation();
                onApplyFix(primaryFix.suggestion);
              }}
            >
              Apply fix
            </Button>
            {diffPreview && (
              <span
                data-testid="fix-diff-preview"
                className="font-mono text-[12px] leading-4 truncate"
              >
                {diffPreview.deleted.length > 0 && (
                  <span className="text-error line-through decoration-error-border">
                    {diffPreview.deleted}
                  </span>
                )}
                {diffPreview.deleted.length > 0 && (
                  <span className="text-text-tertiary"> → </span>
                )}
                <span className="text-success">
                  {diffPreview.inserted.length > 0
                    ? diffPreview.inserted
                    : "(remove)"}
                </span>
              </span>
            )}
          </>
        )}
        <span className="flex-1" />
        <Button
          variant="ghost"
          size="sm"
          data-testid="copy-diagnostic-button"
          leadingIcon={<Icon icon={copied ? Check : Copy} size={12} />}
          onClick={(e) => {
            e.stopPropagation();
            handleCopy();
          }}
        >
          {copied ? "Copied" : "Copy"}
        </Button>
      </div>
    </div>
  );
}
