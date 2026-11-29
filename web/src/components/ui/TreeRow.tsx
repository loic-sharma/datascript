import { ChevronDown, ChevronRight, Loader2 } from "lucide-react";
import { forwardRef, type HTMLAttributes, type ReactNode } from "react";
import { ExtLabel } from "./Badge.tsx";
import { cn } from "./cn.ts";
import {
  FileIcon,
  Icon,
  splitFileExtension,
  type FileIconKind,
} from "./FileIcon.tsx";
import { Tooltip } from "./Tooltip.tsx";

export type TreeRowPreviewState = "hover" | "focus" | "active";

export interface TreeRowProps extends HTMLAttributes<HTMLDivElement> {
  /** Display file or folder name (e.g. `"sales.dsnb"` or `"notebooks"`). */
  name: string;
  /** Workspace entry kind, which selects the monochrome icon and dimming rules. */
  kind: FileIconKind;
  /** Nesting depth (0 = root). Indents by 12px per level with 1px subtle vertical guides. */
  depth?: number;
  /** For directories: whether the folder is expanded. */
  expanded?: boolean;
  /** Highlighted selection (`--fill-selected`, steps dim labels up to `--text-secondary`). */
  selected?: boolean;
  /** Currently open document: adds a 2px `--accent` marker on the left edge and medium weight. */
  active?: boolean;
  /** Shows a spinner in the chevron slot (e.g. while loading a folder's entries). */
  loading?: boolean;
  /** Non-interactive disabled state. */
  disabled?: boolean;
  /** Override tooltip text (defaults to `name`; pass `false` to disable the tooltip). */
  tooltip?: string | false;
  /** Optional trailing slot (e.g. hover actions or gallery state annotation). */
  trailing?: ReactNode;
  /** Dev-gallery helper to lock hover/focus/active styling statically. */
  previewState?: TreeRowPreviewState;
}

/**
 * 24px file-tree row on the 4px grid (DESIGN.md §4, §6, §8).
 * Long file names truncate at the end with `…` while the dim uppercase extension label stays
 * visible and hovering shows the full name in a tooltip.
 */
export const TreeRow = forwardRef<HTMLDivElement, TreeRowProps>(
  function TreeRow(
    {
      name,
      kind,
      depth = 0,
      expanded = false,
      selected = false,
      active = false,
      loading = false,
      disabled = false,
      tooltip,
      trailing,
      previewState,
      className,
      style,
      tabIndex,
      onClick,
      onDoubleClick,
      onKeyDown,
      onContextMenu,
      ...rest
    },
    ref,
  ) {
    const isFolder = kind === "directory" || kind === "folder";
    // Keep text/markdown dimmed alongside `other` until M4-26 / M4-27 make them openable.
    const isOther = kind === "other" || kind === "text" || kind === "markdown";
    const { stem, extension } = splitFileExtension(name, kind);
    const paddingLeft = 8 + depth * 12;
    const tooltipContent = tooltip === false ? undefined : (tooltip ?? name);
    const isSelected = !disabled && selected;
    const isActive = !disabled && active;

    const rowNode = (
      <div
        ref={ref}
        role="treeitem"
        tabIndex={disabled ? -1 : (tabIndex ?? 0)}
        aria-level={depth + 1}
        aria-selected={isSelected}
        aria-expanded={isFolder ? expanded : undefined}
        aria-disabled={disabled || undefined}
        aria-busy={loading || undefined}
        data-selected={isSelected ? "true" : undefined}
        data-active={isActive ? "true" : undefined}
        data-preview={previewState}
        onClick={disabled ? undefined : onClick}
        onDoubleClick={disabled ? undefined : onDoubleClick}
        onKeyDown={disabled ? undefined : onKeyDown}
        onContextMenu={disabled ? undefined : onContextMenu}
        style={{ paddingLeft, ...style }}
        className={cn(
          "relative h-6 mx-1 pr-2 flex items-center gap-1.5 rounded-sm text-[13px] leading-5 whitespace-nowrap select-none cursor-default",
          "transition-[background-color,color] duration-100 ease-ds",
          "focus-visible:outline-none focus-visible:shadow-[inset_0_0_0_1px_var(--accent)]",
          previewState === "focus" && "ds-focus-inset",
          disabled
            ? "text-text-disabled"
            : isOther
              ? "text-text-tertiary"
              : "text-text-primary",
          !disabled &&
            !isSelected &&
            "hover:bg-fill-hover data-[preview=hover]:bg-fill-hover active:bg-fill-pressed data-[preview=active]:bg-fill-pressed",
          isSelected && "bg-fill-selected",
          className,
        )}
        {...rest}
      >
        {/* 2px accent marker for the open/active document */}
        {isActive && (
          <span
            aria-hidden="true"
            className="absolute -left-1 top-1 bottom-1 w-[2px] rounded-[1px] bg-accent"
          />
        )}

        {/* 1px subtle vertical indent guides */}
        {Array.from({ length: depth }, (_, i) => (
          <span
            key={i}
            aria-hidden="true"
            style={{ left: 8 + i * 12 + 5 }}
            className="absolute top-0 bottom-0 w-px bg-border-subtle pointer-events-none"
          />
        ))}

        {/* Chevron or spacer */}
        <span className="w-3 h-3 shrink-0 inline-grid place-items-center text-text-tertiary">
          {loading ? (
            <Icon icon={Loader2} size={12} className="ds-spin" />
          ) : isFolder ? (
            <Icon icon={expanded ? ChevronDown : ChevronRight} size={12} />
          ) : null}
        </span>

        {/* Monochrome file-kind icon */}
        <FileIcon
          kind={kind}
          open={isFolder && expanded}
          className={cn(
            disabled || isOther ? "text-text-disabled" : "text-text-tertiary",
          )}
        />

        {/* Name (end-truncated with ellipsis, DESIGN.md §8) */}
        <span
          className={cn(
            "flex-1 min-w-0 truncate",
            isActive && "font-medium",
          )}
        >
          {stem}
        </span>

        {/* Extension label stays visible outside truncation */}
        {extension && <ExtLabel disabled={disabled}>{extension}</ExtLabel>}

        {trailing}
      </div>
    );

    if (disabled) {
      return rowNode;
    }

    return (
      <Tooltip content={tooltipContent} side="right" align="center">
        {rowNode}
      </Tooltip>
    );
  },
);
