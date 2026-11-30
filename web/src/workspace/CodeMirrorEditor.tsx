import { toggleComment } from "@codemirror/commands";
import { markdown } from "@codemirror/lang-markdown";
import { linter, setDiagnostics } from "@codemirror/lint";
import {
  Compartment,
  EditorState,
  Prec,
  type Extension,
} from "@codemirror/state";
import {
  EditorView,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  placeholder as cmPlaceholder,
  type ViewUpdate,
} from "@codemirror/view";
import { minimalSetup } from "codemirror";
import { useEffect, useRef } from "react";
import { cn } from "../components/ui/cn.ts";
import { toCodeMirrorDiagnostics } from "../editor/cmDiagnostics.ts";
import {
  datascriptLanguage,
  dsSyntaxHighlighting,
} from "../editor/datascriptLanguage.ts";
import type { CellDiagnostic, CellSuggestion } from "../runtime/types.ts";

export type EditorLanguage = "datascript" | "markdown" | "plain";

/**
 * Shared CodeMirror 6 theme built strictly from DataScript semantic CSS tokens
 * (`docs/design/DESIGN.md` §2–§4, §6). Never embeds raw palette hex values.
 */
const dsEditorTheme = EditorView.theme({
  "&": {
    backgroundColor: "transparent",
    color: "var(--text-primary)",
    fontFamily: "var(--ds-font-mono)",
    fontSize: "13px",
    lineHeight: "20px",
    fontFeatureSettings: '"calt" 0',
  },
  "&.cm-focused": {
    outline: "none",
  },
  ".cm-scroller": {
    fontFamily: "var(--ds-font-mono)",
    fontSize: "13px",
    lineHeight: "20px",
    overflowX: "auto",
  },
  ".cm-content": {
    padding: "4px 12px 10px 0",
    caretColor: "var(--text-primary)",
    minHeight: "48px",
  },
  ".cm-line": {
    padding: "0 2px",
  },
  ".cm-gutters": {
    backgroundColor: "transparent",
    borderRight: "none",
    color: "var(--text-disabled)",
    userSelect: "none",
    paddingRight: "8px",
  },
  ".cm-lineNumbers .cm-gutterElement": {
    minWidth: "36px",
    padding: "0 8px 0 8px",
    textAlign: "right",
    fontVariantNumeric: "tabular-nums",
    color: "var(--text-tertiary)",
  },
  ".cm-activeLineGutter": {
    backgroundColor: "transparent",
    color: "var(--text-primary)",
  },
  ".cm-selectionBackground": {
    backgroundColor: "var(--accent-fill) !important",
  },
  "&.cm-focused .cm-selectionBackground": {
    backgroundColor: "var(--accent-fill-strong) !important",
  },
  ".cm-cursor, .cm-dropCursor": {
    borderLeftColor: "var(--text-primary)",
    borderLeftWidth: "1.5px",
  },
  ".cm-placeholder": {
    color: "var(--text-tertiary)",
    fontStyle: "normal",
  },
  // Inline diagnostic wavy squiggles (DESIGN.md §6, overriding CM lint default SVG backgrounds)
  ".cm-lintRange": {
    backgroundImage: "none !important",
    paddingBottom: "0",
    textDecorationLine: "underline",
    textDecorationStyle: "wavy",
    textDecorationThickness: "1px",
    textUnderlineOffset: "3px",
    textDecorationSkipInk: "none",
  },
  ".cm-lintRange-error": {
    textDecorationColor: "var(--error)",
  },
  ".cm-lintRange-warning": {
    textDecorationColor: "var(--warning)",
  },
  ".cm-lintRange-info": {
    textDecorationColor: "var(--info)",
  },
  ".cm-lintRange-active": {
    backgroundColor: "var(--fill-hover)",
    borderRadius: "2px",
  },
  // Diagnostic hover tooltip overlay (DESIGN.md §4, §6)
  ".cm-tooltip": {
    backgroundColor: "var(--surface-overlay)",
    border: "1px solid var(--border-default)",
    borderRadius: "var(--r-lg)",
    boxShadow: "var(--shadow-overlay)",
    color: "var(--text-primary)",
    fontFamily: "var(--ds-font-sans)",
    fontSize: "12px",
    lineHeight: "18px",
    overflow: "hidden",
  },
  ".cm-tooltip-lint": {
    maxWidth: "420px",
    padding: "0",
  },
  ".cm-diagnostic": {
    padding: "8px 12px",
    borderLeftWidth: "3px",
    borderLeftStyle: "solid",
  },
  ".cm-diagnostic-error": {
    borderLeftColor: "var(--error)",
  },
  ".cm-diagnostic-warning": {
    borderLeftColor: "var(--warning)",
  },
  ".cm-diagnostic-info": {
    borderLeftColor: "var(--info)",
  },
  ".cm-diagnosticSource": {
    fontFamily: "var(--ds-font-mono)",
    fontSize: "11px",
    color: "var(--text-tertiary)",
    marginTop: "2px",
  },
  ".cm-diagnosticAction": {
    marginTop: "6px",
    marginLeft: "0",
    padding: "2px 8px",
    height: "24px",
    borderRadius: "var(--r-sm)",
    border: "1px solid var(--border-default)",
    backgroundColor: "var(--surface-raised)",
    color: "var(--text-primary)",
    fontFamily: "var(--ds-font-sans)",
    fontSize: "12px",
    fontWeight: "500",
    cursor: "pointer",
  },
  ".cm-diagnosticAction:hover": {
    backgroundColor: "var(--fill-hover)",
    borderColor: "var(--border-strong)",
  },
  ".cm-diagnosticAction:active": {
    backgroundColor: "var(--fill-selected)",
  },
});

const listenerCompartment = new Compartment();
const placeholderCompartment = new Compartment();
const ariaCompartment = new Compartment();
const languageCompartment = new Compartment();
const keymapCompartment = new Compartment();
const lintCompartment = new Compartment();

function languageExtensionFor(language: EditorLanguage): Extension {
  switch (language) {
    case "datascript":
      return [datascriptLanguage, dsSyntaxHighlighting];
    case "markdown":
      return [markdown(), dsSyntaxHighlighting];
    case "plain":
      return [];
  }
}

/**
 * Creates a fresh CodeMirror 6 `EditorState` with undo/redo history, line numbers, language
 * highlighting, comment toggling (`Cmd/Ctrl+/`), and semantic token styling. Stored per
 * cell/script so switching tabs or cell kinds preserves full undo history and cursor state.
 */
export function createPlainEditorState(
  doc: string,
  options: {
    placeholder?: string;
    ariaLabel?: string;
    language?: EditorLanguage;
  } = {},
): EditorState {
  return EditorState.create({
    doc,
    extensions: [
      minimalSetup,
      lineNumbers(),
      highlightActiveLineGutter(),
      keymap.of([{ key: "Mod-/", run: toggleComment }]),
      dsEditorTheme,
      languageCompartment.of(
        languageExtensionFor(options.language ?? "plain"),
      ),
      placeholderCompartment.of(
        options.placeholder ? cmPlaceholder(options.placeholder) : [],
      ),
      ariaCompartment.of(
        options.ariaLabel
          ? EditorView.contentAttributes.of({ "aria-label": options.ariaLabel })
          : [],
      ),
      keymapCompartment.of([]),
      lintCompartment.of([]),
      listenerCompartment.of([]),
    ],
  });
}

export interface TextRangeEdit {
  readonly from: number;
  readonly to: number;
  readonly insert: string;
}

export interface CodeMirrorHandle {
  focus(): void;
  /** Inserts text at the current selection (or replaces it) as a normal undoable edit. */
  insertSnippet(
    snippetOrFn: string | ((docText: string, cursorOffset: number) => string),
  ): void;
  /** Replaces the entire document text as a normal undoable edit and moves cursor to the end. */
  replaceDoc(text: string): void;
  /** Applies one or more non-overlapping edits atomically as a single undoable transaction. */
  applyEdits(edits: readonly TextRangeEdit[]): void;
  /** Focuses the editor, selects a clamped UTF-16 range, and scrolls it into view. */
  selectRange(from: number, to: number): void;
  /** Returns the latest `EditorState` snapshot (including undo history). */
  getState(): EditorState;
}

export interface CodeMirrorEditorProps {
  /** Stable identifier for this editor instance (re-mounting with the same ID reuses stored state). */
  editorId: string;
  /** Initial document text if no saved `EditorState` exists yet. */
  initialDoc: string;
  /** Optional saved `EditorState` map keyed by `editorId` so undo history persists across tab switches. */
  stateCache: Map<string, EditorState>;
  /** Accessible label on `.cm-content`. */
  ariaLabel: string;
  /** Syntax highlighting mode (`"datascript"`, `"markdown"`, or `"plain"`). */
  language?: EditorLanguage;
  /** Optional placeholder shown when empty. */
  placeholder?: string;
  /** Live diagnostics for this cell/script, rendered as inline squiggles + hover tooltips. */
  diagnostics?: readonly CellDiagnostic[];
  /** Called when the user invokes a quick-fix action from an inline squiggle hover tooltip. */
  onApplySuggestion?: (suggestion: CellSuggestion) => void;
  /** Whether inline quick-fix suggestions are fresh for the current document revision. */
  canApplySuggestion?: boolean;
  /** Called whenever the document text changes due to editing. */
  onDocChange: (nextText: string, state: EditorState) => void;
  /** Called whenever focus enters the editor. */
  onFocus?: () => void;
  /** Optional high-priority `Cmd/Ctrl+Enter` handler (return `true` when handled). */
  onModEnter?: () => boolean;
  /** Optional high-priority `Shift+Enter` handler (return `true` when handled). */
  onShiftEnter?: () => boolean;
  /** Optional low-priority `Escape` handler (return `true` when handled). */
  onEscape?: () => boolean;
  /** When `true`, focuses the editor automatically on mount. */
  autoFocus?: boolean;
  /** Registers an imperative handle for snippet insertion, edits, and focusing. */
  registerHandle?: (editorId: string, handle: CodeMirrorHandle | null) => void;
  className?: string;
}

/**
 * CodeMirror 6 editor wrapper supporting DataScript and Markdown syntax highlighting (D-026),
 * inline diagnostic squiggles with quick-fix hover tooltips, and per-cell undo persistence.
 */
export function CodeMirrorEditor({
  editorId,
  initialDoc,
  stateCache,
  ariaLabel,
  language = "plain",
  placeholder,
  diagnostics,
  onApplySuggestion,
  canApplySuggestion = true,
  onDocChange,
  onFocus,
  onModEnter,
  onShiftEnter,
  onEscape,
  autoFocus = false,
  registerHandle,
  className,
}: CodeMirrorEditorProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const onDocChangeRef = useRef(onDocChange);
  const onFocusRef = useRef(onFocus);
  const onModEnterRef = useRef(onModEnter);
  const onShiftEnterRef = useRef(onShiftEnter);
  const onEscapeRef = useRef(onEscape);
  const onApplySuggestionRef = useRef(onApplySuggestion);
  const canApplySuggestionRef = useRef(canApplySuggestion);
  onDocChangeRef.current = onDocChange;
  onFocusRef.current = onFocus;
  onModEnterRef.current = onModEnter;
  onShiftEnterRef.current = onShiftEnter;
  onEscapeRef.current = onEscape;
  onApplySuggestionRef.current = onApplySuggestion;
  canApplySuggestionRef.current = canApplySuggestion;

  useEffect(() => {
    const parent = hostRef.current;
    if (!parent) {
      return;
    }

    const cached = stateCache.get(editorId);
    const startState =
      cached ??
      createPlainEditorState(initialDoc, {
        placeholder,
        ariaLabel,
        language,
      });

    const view = new EditorView({
      state: startState,
      parent,
    });
    viewRef.current = view;

    const updateExt = [
      EditorView.updateListener.of((update: ViewUpdate) => {
        stateCache.set(editorId, update.state);
        if (update.docChanged) {
          onDocChangeRef.current(update.state.doc.toString(), update.state);
        }
      }),
      EditorView.domEventHandlers({
        focus: () => {
          onFocusRef.current?.();
          return false;
        },
      }),
    ];

    const customKeymap = [
      Prec.high(
        keymap.of([
          {
            key: "Mod-Enter",
            run: () => onModEnterRef.current?.() ?? false,
          },
          {
            key: "Shift-Enter",
            run: () => onShiftEnterRef.current?.() ?? false,
          },
        ]),
      ),
      // Low precedence so CodeMirror's own Escape handlers (such as `simplifySelection` from
      // `minimalSetup`'s `defaultKeymap` collapsing an active selection, or future completion
      // popups) run first before exiting the editor.
      Prec.low(
        keymap.of([
          {
            key: "Escape",
            run: () => onEscapeRef.current?.() ?? false,
          },
        ]),
      ),
    ];

    // Filter out quick-fix actions dynamically when opening a hover tooltip on stale diagnostics,
    // without calling `setDiagnostics` or disturbing CodeMirror's transaction-mapped lint ranges.
    const lintTooltipFilter = linter(null, {
      tooltipFilter: (diags) =>
        canApplySuggestionRef.current
          ? [...diags]
          : diags.map(({ actions: _actions, ...rest }) => rest),
    });

    // Attach live listeners + current language/placeholder/aria/keymaps without touching undo history.
    view.dispatch({
      effects: [
        listenerCompartment.reconfigure(updateExt),
        languageCompartment.reconfigure(languageExtensionFor(language)),
        placeholderCompartment.reconfigure(
          placeholder ? cmPlaceholder(placeholder) : [],
        ),
        ariaCompartment.reconfigure(
          EditorView.contentAttributes.of({ "aria-label": ariaLabel }),
        ),
        keymapCompartment.reconfigure(customKeymap),
        lintCompartment.reconfigure(lintTooltipFilter),
      ],
    });
    stateCache.set(editorId, view.state);

    const handle: CodeMirrorHandle = {
      focus() {
        view.focus();
      },
      insertSnippet(snippetOrFn) {
        const { from, to } = view.state.selection.main;
        const docText = view.state.doc.toString();
        const text =
          typeof snippetOrFn === "function"
            ? snippetOrFn(docText, from)
            : snippetOrFn;
        view.dispatch({
          changes: { from, to, insert: text },
          selection: { anchor: from + text.length },
          scrollIntoView: true,
        });
        view.focus();
      },
      replaceDoc(text) {
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: text },
          selection: { anchor: text.length },
          scrollIntoView: true,
        });
        view.focus();
      },
      applyEdits(edits) {
        if (edits.length === 0) {
          return;
        }
        const docLen = view.state.doc.length;
        const clamped = edits
          .map((e) => {
            const from = Math.max(0, Math.min(e.from, docLen));
            const to = Math.max(from, Math.min(e.to, docLen));
            return { from, to, insert: e.insert };
          })
          .sort((a, b) => a.from - b.from || a.to - b.to);

        // Skip any overlapping edits so CodeMirror's ChangeSet never throws RangeError.
        const nonOverlapping: Array<{
          from: number;
          to: number;
          insert: string;
        }> = [];
        let prevTo = 0;
        for (const edit of clamped) {
          if (edit.from < prevTo) {
            continue;
          }
          nonOverlapping.push(edit);
          prevTo = edit.to;
        }
        if (nonOverlapping.length === 0) {
          return;
        }

        // Compute the cursor anchor at the end of the last edit in the post-edit document.
        let delta = 0;
        let lastAnchor = 0;
        for (const edit of nonOverlapping) {
          lastAnchor = edit.from + delta + edit.insert.length;
          delta += edit.insert.length - (edit.to - edit.from);
        }

        view.dispatch({
          changes: nonOverlapping,
          selection: { anchor: lastAnchor },
          scrollIntoView: true,
        });
        view.focus();
      },
      selectRange(rawFrom, rawTo) {
        const docLen = view.state.doc.length;
        const anchor = Math.max(0, Math.min(rawFrom, docLen));
        const head = Math.max(anchor, Math.min(rawTo, docLen));
        view.dispatch({
          selection: { anchor, head },
          scrollIntoView: true,
        });
        view.focus();
      },
      getState() {
        return view.state;
      },
    };
    registerHandle?.(editorId, handle);
    if (autoFocus) {
      view.focus();
    }

    return () => {
      if (stateCache.has(editorId)) {
        stateCache.set(editorId, view.state);
      }
      registerHandle?.(editorId, null);
      view.destroy();
      viewRef.current = null;
    };
    // Intentionally keyed only on `editorId` and `stateCache`: `initialDoc` is only read when no
    // cached state exists; language/placeholder/ariaLabel/diagnostics updates are handled below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editorId, stateCache]);

  // Keep language, placeholder, and ariaLabel synchronized without recreating the EditorView.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) {
      return;
    }
    view.dispatch({
      effects: [
        languageCompartment.reconfigure(languageExtensionFor(language)),
        placeholderCompartment.reconfigure(
          placeholder ? cmPlaceholder(placeholder) : [],
        ),
        ariaCompartment.reconfigure(
          EditorView.contentAttributes.of({ "aria-label": ariaLabel }),
        ),
      ],
    });
  }, [language, placeholder, ariaLabel]);

  // Push live diagnostic squiggles into `@codemirror/lint` only when diagnostics or the editor
  // instance change — never on `canApplySuggestion` flips, so CodeMirror's transaction-mapped
  // lint ranges are preserved while typing before the next check lands.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) {
      return;
    }
    const applyIfFresh = onApplySuggestionRef.current
      ? (suggestion: CellSuggestion) => {
          if (canApplySuggestionRef.current) {
            onApplySuggestionRef.current?.(suggestion);
          }
        }
      : undefined;
    const cmDiagnostics =
      diagnostics && diagnostics.length > 0
        ? toCodeMirrorDiagnostics(
            diagnostics,
            view.state.doc.length,
            applyIfFresh,
          )
        : [];
    view.dispatch(setDiagnostics(view.state, cmDiagnostics));
  }, [diagnostics, editorId, stateCache]);

  return (
    <div
      ref={hostRef}
      data-testid="cm-editor"
      data-editor-id={editorId}
      data-editor-language={language}
      className={cn("w-full min-w-0", className)}
    />
  );
}
