import {
  Database,
  File,
  FileCode,
  FileText,
  Folder,
  FolderOpen,
  Notebook,
  Table,
  type LucideIcon,
} from "lucide-react";
import type { FileEntryKind } from "../../runtime/types.ts";
import { cn } from "./cn.ts";

export type IconSize = 16 | 12;

export interface IconProps {
  icon: LucideIcon;
  /** 16px (stroke 1.5) default; 12px (stroke 1.75) only inside 24px controls and status lines (DESIGN.md §5). */
  size?: IconSize;
  className?: string;
  "aria-label"?: string;
}

/**
 * Renders a monochrome Lucide SVG icon at the approved design-system size and stroke width.
 */
export function Icon({
  icon: LucideComponent,
  size = 16,
  className,
  "aria-label": ariaLabel,
}: IconProps) {
  const strokeWidth = size === 12 ? 1.75 : 1.5;
  return (
    <LucideComponent
      size={size}
      strokeWidth={strokeWidth}
      role={ariaLabel ? "img" : undefined}
      aria-hidden={ariaLabel ? undefined : true}
      aria-label={ariaLabel}
      className={cn("shrink-0", className)}
    />
  );
}

export type FileIconKind = FileEntryKind | "folder" | "table";

/**
 * Maps a workspace entry kind to its monochrome Lucide icon (DESIGN.md §5).
 */
export function getFileKindIcon(
  kind: FileIconKind,
  open = false,
): LucideIcon {
  switch (kind) {
    case "notebook":
      return Notebook;
    case "script":
      return FileCode;
    case "data":
      return Table;
    case "directory":
    case "folder":
      return open ? FolderOpen : Folder;
    case "table":
      return Database;
    case "text":
      return FileText;
    // M4-27 adds Markdown tab UI and dedicated tree styling.
    case "markdown":
    case "other":
      return File;
  }
}

export interface FileIconProps {
  kind: FileIconKind;
  /** Only applies to `directory` / `folder` kinds. */
  open?: boolean;
  size?: IconSize;
  className?: string;
  "aria-label"?: string;
}

/**
 * Monochrome file-kind icon. File types are distinguished by shape + dim extension label,
 * never by color (DESIGN.md §5).
 */
export function FileIcon({
  kind,
  open = false,
  size = 16,
  className,
  "aria-label": ariaLabel,
}: FileIconProps) {
  const Component = getFileKindIcon(kind, open);
  return (
    <Icon
      icon={Component}
      size={size}
      className={className}
      aria-label={ariaLabel}
    />
  );
}

/**
 * Splits a file name into display stem and uppercase extension label for recognized workspace
 * file kinds (`notebook`, `script`, `data`, `text`), keeping hidden files and `other` files intact.
 */
export function splitFileExtension(
  name: string,
  kind: FileIconKind,
): { stem: string; extension: string | null } {
  if (
    kind === "directory" ||
    kind === "folder" ||
    kind === "table" ||
    kind === "markdown" ||
    kind === "other"
  ) {
    return { stem: name, extension: null };
  }
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) {
    return { stem: name, extension: null };
  }
  const extension = name.slice(dot + 1);
  if (
    kind === "text" &&
    (extension.length > 10 || !/^[a-z0-9_-]+$/i.test(extension))
  ) {
    return { stem: name, extension: null };
  }
  return {
    stem: name.slice(0, dot),
    extension,
  };
}
