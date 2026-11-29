import { extendTailwindMerge } from "tailwind-merge";

const twMerge = extendTailwindMerge({
  extend: {
    theme: {
      color: [
        "surface-sunken",
        "surface-base",
        "surface-raised",
        "surface-overlay",
        "surface-grid-header",
        "surface-banner",
        "fill-hover",
        "fill-selected",
        "fill-pressed",
        "border-subtle",
        "border-default",
        "border-strong",
        "text-primary",
        "text-secondary",
        "text-tertiary",
        "text-disabled",
        "text-on-accent",
        "accent",
        "accent-hover",
        "accent-strong",
        "accent-fill",
        "accent-fill-strong",
        "error",
        "error-fill",
        "error-border",
        "warning",
        "warning-fill",
        "warning-border",
        "success",
        "success-fill",
        "success-border",
        "info",
        "info-fill",
        "info-border",
        "syn-keyword",
        "syn-function",
        "syn-string",
        "syn-number",
        "syn-type",
        "syn-operator",
        "syn-comment",
        "viz-1",
        "viz-2",
        "viz-3",
        "viz-4",
        "viz-5",
        "viz-6",
        "viz-7",
        "viz-8",
        "scrim",
      ],
    },
  },
});

/**
 * Joins truthy CSS class names and resolves conflicting Tailwind utilities (including custom
 * DataScript design-system color tokens) so caller `className` overrides work deterministically.
 */
export function cn(
  ...parts: ReadonlyArray<string | false | null | undefined>
): string {
  const joined: string[] = [];
  for (const part of parts) {
    if (part) {
      joined.push(part);
    }
  }
  return joined.length === 0 ? "" : twMerge(joined.join(" "));
}
