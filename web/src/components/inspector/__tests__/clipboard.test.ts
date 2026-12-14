// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { copyTextToClipboard } from "../clipboard.ts";

let originalClipboard: Clipboard | undefined;
let originalExecCommand: typeof document.execCommand | undefined;

beforeEach(() => {
  originalClipboard = navigator.clipboard;
  originalExecCommand = document.execCommand;
});

afterEach(() => {
  document.body.innerHTML = "";
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: originalClipboard,
  });
  Object.defineProperty(document, "execCommand", {
    configurable: true,
    writable: true,
    value: originalExecCommand,
  });
  vi.restoreAllMocks();
});

describe("inspector copyTextToClipboard (M4-40)", () => {
  it("uses navigator.clipboard.writeText when available", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    await expect(copyTextToClipboard("amount")).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledWith("amount");
  });

  it("falls back to execCommand('copy') and preserves keyboard focus on the previously focused element", async () => {
    const writeText = vi.fn(async () => {
      throw new Error("Clipboard denied");
    });
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const btn = document.createElement("button");
    btn.textContent = "Copy column";
    document.body.appendChild(btn);
    btn.focus();
    expect(document.activeElement).toBe(btn);

    const focusSpy = vi.spyOn(btn, "focus");
    const execCommand = vi.fn(() => {
      const ta = document.querySelector("textarea");
      expect(ta).not.toBeNull();
      expect(ta?.value).toBe("customer_id");
      return true;
    });
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      writable: true,
      value: execCommand,
    });

    await expect(copyTextToClipboard("customer_id")).resolves.toBe(true);

    expect(writeText).toHaveBeenCalledWith("customer_id");
    expect(execCommand).toHaveBeenCalledWith("copy");
    expect(document.querySelector("textarea")).toBeNull();
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });
    expect(document.activeElement).toBe(btn);
  });

  it("returns false and still restores focus when navigator.clipboard is absent and execCommand throws", async () => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: undefined,
    });

    const btn = document.createElement("button");
    document.body.appendChild(btn);
    btn.focus();

    Object.defineProperty(document, "execCommand", {
      configurable: true,
      writable: true,
      value: vi.fn(() => {
        throw new Error("execCommand unsupported");
      }),
    });

    await expect(copyTextToClipboard("secret")).resolves.toBe(false);
    expect(document.querySelector("textarea")).toBeNull();
    expect(document.activeElement).toBe(btn);
  });
});
