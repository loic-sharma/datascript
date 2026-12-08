/**
 * Platform helpers for rendering OS-appropriate shortcut hints (`⌘` vs `Ctrl`).
 */

export function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") {
    return false;
  }
  const platform =
    (navigator as Navigator & { userAgentData?: { platform?: string } })
      .userAgentData?.platform ||
    navigator.platform ||
    navigator.userAgent ||
    "";
  return /mac|iphone|ipad|ipod/i.test(platform);
}

export function modKeyDisplay(): string {
  return isMacPlatform() ? "⌘" : "Ctrl";
}

export function shiftKeyDisplay(): string {
  return isMacPlatform() ? "⇧" : "Shift";
}

export function escapeKeyDisplay(): string {
  return isMacPlatform() ? "⎋" : "Esc";
}

export function formatShortcutKeys(
  key: string,
  options: { mod?: boolean; shift?: boolean; alt?: boolean } = {},
): readonly string[] {
  const mac = isMacPlatform();
  const keys: string[] = [];
  if (mac) {
    // macOS convention: ⌥ / ⇧ / ⌘ + Key
    if (options.alt) keys.push("⌥");
    if (options.shift) keys.push("⇧");
    if (options.mod) keys.push("⌘");
  } else {
    // Windows / Linux convention: Ctrl / Shift / Alt + Key
    if (options.mod) keys.push("Ctrl");
    if (options.shift) keys.push("Shift");
    if (options.alt) keys.push("Alt");
  }
  keys.push(key);
  return keys;
}
