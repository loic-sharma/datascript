import type { EditorState } from "@codemirror/state";
import { Check, Pencil } from "lucide-react";
import {
  useCallback,
  useEffect,
  useRef,
  type MouseEvent,
  type ReactNode,
} from "react";
import {
  CodeMirrorEditor,
  type CodeMirrorHandle,
} from "../../workspace/CodeMirrorEditor.tsx";
import { formatShortcutKeys } from "../../workspace/platform.ts";
import { cn } from "../ui/cn.ts";
import { Icon, IconButton, KbdGroup, Tooltip } from "../ui/index.ts";
import { MarkdownView } from "./MarkdownView.tsx";

export interface MarkdownEditableProps {
  /** Raw GFM Markdown text. */
  value: string;
  /** Controlled edit/render state (`false` = rendered view, `true` = CodeMirror Markdown editor). */
  editing: boolean;
  /** Called to toggle between rendered view and edit mode. */
  onEditingChange: (editing: boolean) => void;
  /** Called whenever the raw Markdown text changes in edit mode. */
  onChange: (nextText: string) => void;
  /** Stable CodeMirror state key for undo/redo persistence across edit/view toggles & tab switches. */
  editorId: string;
  /** Shared CodeMirror `EditorState` cache. */
  stateCache: Map<string, EditorState>;
  /** Accessible label for the Markdown CodeMirror editor. */
  ariaLabel: string;
  /** Placeholder shown inside an empty editor. */
  placeholder?: string;
  /** Placeholder shown in rendered view when empty. */
  emptyPlaceholder?: string;
  /** When `true`, hides the edit toggle and disables entering edit mode (e.g. read-only `.md` files in M4-27). */
  readOnly?: boolean;
  /** Whether the surrounding container is currently focused (keeps floating toolbar visible). */
  isFocused?: boolean;
  /** Called when focus enters the editor or rendered view. */
  onFocus?: () => void;
  /** Called when `Esc` exits edit mode so the host can focus the cell frame / container. */
  onEscapeToView?: () => void;
  /** Optional `Shift+Enter` handler (used by notebook cells to render & advance; omitted by `.md` tabs). */
  onRenderAndAdvance?: () => void;
  /** Optional handle registration for imperative editor focus. */
  registerHandle?: (editorId: string, handle: CodeMirrorHandle | null) => void;
  /** Optional leading slot inside the 32px edit-mode header (e.g. kind label or file label). */
  editHeaderLeading?: ReactNode;
  /** Optional extra trailing toolbar controls shown in edit mode (e.g. kind switch, overflow menu). */
  editToolbarActions?: ReactNode;
  /** Optional extra trailing toolbar controls shown in rendered view's floating pill (e.g. overflow menu). */
  viewToolbarActions?: ReactNode;
  /** Extra classes for the rendered prose container. */
  viewClassName?: string;
  /** Extra classes for the CodeMirror editor wrapper. */
  editorClassName?: string;
}

/**
 * Standalone, canvas-independent Markdown viewer and editor with a pencil/check edit-view toggle
 * (WEB_UI.md §4.2, DESIGN.md §6). Reused unchanged by notebook Markdown cells (M4-15) and `.md`
 * file tabs (M4-27).
 */
export function MarkdownEditable({
  value,
  editing,
  onEditingChange,
  onChange,
  editorId,
  stateCache,
  ariaLabel,
  placeholder = "# Heading or notes…",
  emptyPlaceholder = "Empty Markdown — click to edit",
  readOnly = false,
  isFocused = false,
  onFocus,
  onEscapeToView,
  onRenderAndAdvance,
  registerHandle,
  editHeaderLeading,
  editToolbarActions,
  viewToolbarActions,
  viewClassName,
  editorClassName,
}: MarkdownEditableProps) {
  const renderShortcut = formatShortcutKeys("↵", { mod: true });
  // Track edit-mode transitions inside `useEffect` (StrictMode-safe) and focus CodeMirror
  // via its handle so standalone consumers (such as M4-27 `.md` tabs) need zero extra plumbing.
  const editorHandleRef = useRef<CodeMirrorHandle | null>(null);
  const wasEditingRef = useRef(editing);

  const handleRegister = useCallback(
    (id: string, handle: CodeMirrorHandle | null) => {
      editorHandleRef.current = handle;
      registerHandle?.(id, handle);
    },
    [registerHandle],
  );

  useEffect(() => {
    if (editing && !readOnly && !wasEditingRef.current) {
      editorHandleRef.current?.focus();
    }
    wasEditingRef.current = editing && !readOnly;
  }, [editing, readOnly]);

  const handleViewClick = (e: MouseEvent<HTMLDivElement>) => {
    if (readOnly) {
      return;
    }
    const target = e.target as HTMLElement | null;
    // Let links and interactive controls inside the rendered view work normally.
    if (target?.closest("a, button, summary, details")) {
      return;
    }
    // Preserve drag-selection of prose text on single click.
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed && selection.toString().length > 0) {
      return;
    }
    onEditingChange(true);
  };

  const handleViewDoubleClick = (e: MouseEvent<HTMLDivElement>) => {
    if (readOnly) {
      return;
    }
    const target = e.target as HTMLElement | null;
    if (target?.closest("a, button")) {
      return;
    }
    onEditingChange(true);
  };

  if (editing && !readOnly) {
    return (
      <div data-testid="markdown-editor-mode">
        <div className="h-8 flex items-center gap-2 pl-2 pr-2 border-b border-border-subtle">
          <Tooltip
            side="top"
            content={
              <span className="inline-flex items-center gap-2">
                <span>Render Markdown</span>
                <KbdGroup keys={renderShortcut} />
              </span>
            }
          >
            <IconButton
              aria-label="Render Markdown"
              data-testid="markdown-render-button"
              onClick={(e) => {
                e.stopPropagation();
                onEditingChange(false);
                onEscapeToView?.();
              }}
            >
              <Icon icon={Check} size={16} />
            </IconButton>
          </Tooltip>
          {editHeaderLeading}
          <span className="flex-1" />
          <div className="flex items-center gap-1">{editToolbarActions}</div>
        </div>
        <CodeMirrorEditor
          editorId={editorId}
          initialDoc={value}
          stateCache={stateCache}
          ariaLabel={ariaLabel}
          language="markdown"
          placeholder={placeholder}
          onDocChange={(nextText) => onChange(nextText)}
          onFocus={onFocus}
          onModEnter={() => {
            onEditingChange(false);
            onEscapeToView?.();
            return true;
          }}
          onShiftEnter={
            onRenderAndAdvance
              ? () => {
                  onEditingChange(false);
                  onRenderAndAdvance();
                  return true;
                }
              : undefined
          }
          onEscape={() => {
            onEditingChange(false);
            onEscapeToView?.();
            return true;
          }}
          registerHandle={handleRegister}
          className={editorClassName}
        />
      </div>
    );
  }

  return (
    <div
      data-testid="markdown-view-mode"
      className="group/mdview relative"
      onClick={handleViewClick}
      onDoubleClick={handleViewDoubleClick}
    >
      {/* Floating raised pill toolbar on top-right edge (DESIGN.md §6) */}
      {(!readOnly || viewToolbarActions) && (
        <div
          className={cn(
            "absolute -top-3 right-2 z-10 flex items-center gap-0.5 rounded-md border border-border-default bg-surface-overlay p-0.5 shadow-overlay transition-opacity duration-100",
            isFocused
              ? "opacity-100"
              : "opacity-0 group-hover/mdview:opacity-100 group-focus-within/mdview:opacity-100",
          )}
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          {!readOnly && (
            <Tooltip content="Edit Markdown" side="top">
              <IconButton
                aria-label="Edit Markdown"
                data-testid="markdown-edit-button"
                onClick={(e) => {
                  e.stopPropagation();
                  onEditingChange(true);
                }}
              >
                <Icon icon={Pencil} size={16} />
              </IconButton>
            </Tooltip>
          )}
          {viewToolbarActions}
        </div>
      )}

      <MarkdownView
        source={value}
        emptyPlaceholder={readOnly ? "Empty Markdown file" : emptyPlaceholder}
        className={cn(
          "px-4 py-2",
          !readOnly && "cursor-text",
          viewClassName,
        )}
      />
    </div>
  );
}
