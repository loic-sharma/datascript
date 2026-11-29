/**
 * Joins truthy CSS class names into a single space-separated string.
 */
export function cn(
  ...parts: ReadonlyArray<string | false | null | undefined>
): string {
  let out = "";
  for (const part of parts) {
    if (part) {
      out = out ? `${out} ${part}` : part;
    }
  }
  return out;
}
