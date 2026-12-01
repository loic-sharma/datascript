/**
 * Copies `text` to the system clipboard with a synchronous `execCommand("copy")` fallback
 * for non-HTTPS contexts and automated browsers where `navigator.clipboard` may reject.
 * Preserves keyboard focus on the previously focused element during fallback copying.
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  const fallbackCopy = (): boolean => {
    if (typeof document === "undefined") {
      return false;
    }
    const prevActive =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.top = "0";
    textarea.style.left = "0";
    textarea.style.opacity = "0";
    textarea.style.pointerEvents = "none";
    document.body.appendChild(textarea);
    textarea.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch {
      ok = false;
    } finally {
      document.body.removeChild(textarea);
      if (prevActive && prevActive.isConnected) {
        prevActive.focus({ preventScroll: true });
      }
    }
    return ok;
  };

  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return fallbackCopy();
    }
  }
  return fallbackCopy();
}
