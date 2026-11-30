import type { Diagnostic as CMDiagnostic } from "@codemirror/lint";
import { getPrimaryMachineApplicableFix } from "../components/diagnostics/diagnosticHelpers.ts";
import type { CellDiagnostic, CellSuggestion } from "../runtime/types.ts";

export { getPrimaryMachineApplicableFix };

/**
 * Clamps a UTF-16 diagnostic range `[start, end]` safely into `[0, docLength]`, widening a
 * zero-width span by one character when possible so inline wavy squiggles remain visible.
 */
export function clampDiagnosticRange(
  start: number,
  end: number,
  docLength: number,
): { readonly from: number; readonly to: number } {
  const from = Math.max(0, Math.min(start, docLength));
  let to = Math.max(from, Math.min(end, docLength));
  if (from === to && docLength > 0) {
    if (from < docLength) {
      to = from + 1;
    } else {
      return { from: Math.max(0, from - 1), to: from };
    }
  }
  return { from, to };
}

/**
 * Converts DataScript `CellDiagnostic` entries into CodeMirror 6 `@codemirror/lint` diagnostics
 * with clamped UTF-16 ranges and clickable quick-fix actions for machine-applicable suggestions.
 */
export function toCodeMirrorDiagnostics(
  diagnostics: readonly CellDiagnostic[],
  docLength: number,
  onApplySuggestion?: (suggestion: CellSuggestion) => void,
): CMDiagnostic[] {
  const out: CMDiagnostic[] = [];
  for (const diag of diagnostics) {
    if (!diag.primary) {
      continue;
    }
    const { from, to } = clampDiagnosticRange(
      diag.primary.span.start,
      diag.primary.span.end,
      docLength,
    );
    const fix = getPrimaryMachineApplicableFix(diag);
    const labelSuffix = diag.primary.message
      ? ` — ${diag.primary.message}`
      : "";
    const actions: CMDiagnostic["actions"] =
      fix && onApplySuggestion
        ? [
            {
              name: "Apply fix",
              apply() {
                onApplySuggestion(fix.suggestion);
              },
            },
          ]
        : undefined;

    out.push({
      from,
      to,
      severity: diag.severity,
      source: diag.code,
      message: `${diag.message}${labelSuffix}`,
      ...(actions ? { actions } : {}),
    });
  }
  return out;
}
