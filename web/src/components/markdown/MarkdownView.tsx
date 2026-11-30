import { useMemo } from "react";
import { cn } from "../ui/cn.ts";
import { renderSanitizedMarkdown } from "./sanitizeMarkdown.ts";

export interface MarkdownViewProps {
  /** Raw GFM Markdown source text. */
  source: string;
  /** Placeholder text shown when `source` is empty or whitespace-only. */
  emptyPlaceholder?: string;
  className?: string;
}

/**
 * Pure, canvas-independent GFM Markdown viewer backed by DOMPurify sanitization
 * (WEB_UI.md §4.2, DESIGN.md §3). Shared by notebook Markdown cells (M4-15) and `.md` file tabs
 * (M4-27).
 */
export function MarkdownView({
  source,
  emptyPlaceholder = "Empty Markdown — click to edit",
  className,
}: MarkdownViewProps) {
  const html = useMemo(() => renderSanitizedMarkdown(source), [source]);

  if (!html) {
    return (
      <div
        data-testid="markdown-rendered"
        data-empty="true"
        className={cn(
          "ds-prose text-[13px] leading-5 text-text-tertiary italic select-none",
          className,
        )}
      >
        {emptyPlaceholder}
      </div>
    );
  }

  return (
    <div
      data-testid="markdown-rendered"
      className={cn("ds-prose", className)}
      // HTML is produced by `marked` and sanitized through DOMPurify (`sanitizeMarkdown.ts`)
      // with strict tag/attribute allowlists and remote/relative image blocking.
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}
