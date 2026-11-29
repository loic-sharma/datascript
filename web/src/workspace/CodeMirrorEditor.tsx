import { Compartment, EditorState } from "@codemirror/state";
import {
  EditorView,
  highlightActiveLineGutter,
  lineNumbers,
  placeholder as cmPlaceholder,
  type ViewUpdate,
} from "@codemirror/view";
import { minimalSetup } from "codemirror";
import { useEffect, useRef } from "react";
import { cn } from "../components/ui/cn.ts";

/**
 * Shared CodeMirror 6 theme built strictly from DataScript semantic CSS tokens
 * (`docs/design/DESIGN.md` §2–§4). Never embeds raw palette hex values.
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
});

const listenerCompartment = new Compartment();
const placeholderCompartment = new Compartment();
const ariaCompartment = new Compartment();

/**
 * Creates a fresh CodeMirror 6 `EditorState` with undo/redo history, line numbers, and token
 * styling. Stored per cell/script so switching tabs preserves full undo history and cursor state.
 */
export function createPlainEditorState(
  doc: string,
  options: { placeholder?: string; ariaLabel?: string } = {},
): EditorState {
  return EditorState.create({
    doc,
    extensions: [
      minimalSetup,
      lineNumbers(),
      highlightActiveLineGutter(),
      dsEditorTheme,
      placeholderCompartment.of(
        options.placeholder ? cmPlaceholder(options.placeholder) : [],
      ),
      ariaCompartment.of(
        options.ariaLabel
          ? EditorView.contentAttributes.of({ "aria-label": options.ariaLabel })
          : [],
      ),
      listenerCompartment.of([]),
    ],
  });
}

export interface CodeMirrorHandle {
  focus(): void;
  /** Inserts text at the current selection (or replaces it) as a normal undoable edit. */
  insertSnippet(
    snippetOrFn: string | ((docText: string, cursorOffset: number) => string),
  ): void;
  /** Replaces the entire document text as a normal undoable edit and moves cursor to the end. */
  replaceDoc(text: string): void;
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
  /** Optional placeholder shown when empty. */
  placeholder?: string;
  /** Called whenever the document text changes due to editing. */
  onDocChange: (nextText: string, state: EditorState) => void;
  /** Called whenever focus enters the editor. */
  onFocus?: () => void;
  /** Registers an imperative handle for snippet insertion and focusing. */
  registerHandle?: (editorId: string, handle: CodeMirrorHandle | null) => void;
  className?: string;
}

/**
 * Plain CodeMirror 6 editor wrapper (M4-02).
 * M4-15 layers DataScript syntax highlighting, Markdown rendering, and live checking on top.
 */
export function CodeMirrorEditor({
  editorId,
  initialDoc,
  stateCache,
  ariaLabel,
  placeholder,
  onDocChange,
  onFocus,
  registerHandle,
  className,
}: CodeMirrorEditorProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const onDocChangeRef = useRef(onDocChange);
  const onFocusRef = useRef(onFocus);
  onDocChangeRef.current = onDocChange;
  onFocusRef.current = onFocus;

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

    // Attach live listeners + current placeholder/aria attributes without touching undo history.
    view.dispatch({
      effects: [
        listenerCompartment.reconfigure(updateExt),
        placeholderCompartment.reconfigure(
          placeholder ? cmPlaceholder(placeholder) : [],
        ),
        ariaCompartment.reconfigure(
          EditorView.contentAttributes.of({ "aria-label": ariaLabel }),
        ),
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
      getState() {
        return view.state;
      },
    };
    registerHandle?.(editorId, handle);

    return () => {
      if (stateCache.has(editorId)) {
        stateCache.set(editorId, view.state);
      }
      registerHandle?.(editorId, null);
      view.destroy();
      viewRef.current = null;
    };
    // Intentionally keyed only on `editorId` and `stateCache`: `initialDoc` is only read when no
    // cached state exists; placeholder/ariaLabel updates are handled by the effect below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editorId, stateCache]);

  // Keep placeholder and ariaLabel synchronized without recreating the EditorView.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) {
      return;
    }
    view.dispatch({
      effects: [
        placeholderCompartment.reconfigure(
          placeholder ? cmPlaceholder(placeholder) : [],
        ),
        ariaCompartment.reconfigure(
          EditorView.contentAttributes.of({ "aria-label": ariaLabel }),
        ),
      ],
    });
  }, [placeholder, ariaLabel]);

  return (
    <div
      ref={hostRef}
      data-testid="cm-editor"
      data-editor-id={editorId}
      className={cn("w-full min-w-0", className)}
    />
  );
}
