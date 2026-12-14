// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThemeProvider, useTheme } from "../ThemeProvider.tsx";
import { applyThemeToDocument } from "../theme.ts";

interface FakeMediaQueryList {
  matches: boolean;
  media: string;
  addEventListener: ReturnType<typeof vi.fn>;
  removeEventListener: ReturnType<typeof vi.fn>;
  dispatchChange: (nextMatches: boolean) => void;
}

function createFakeMatchMedia(initialMatches: boolean): {
  mql: FakeMediaQueryList;
  matchMedia: typeof window.matchMedia;
} {
  const listeners = new Set<(event: MediaQueryListEvent) => void>();
  const mql: FakeMediaQueryList = {
    matches: initialMatches,
    media: "(prefers-color-scheme: light)",
    addEventListener: vi.fn((type: string, cb: (e: MediaQueryListEvent) => void) => {
      if (type === "change") {
        listeners.add(cb);
      }
    }),
    removeEventListener: vi.fn(
      (type: string, cb: (e: MediaQueryListEvent) => void) => {
        if (type === "change") {
          listeners.delete(cb);
        }
      },
    ),
    dispatchChange(nextMatches: boolean) {
      mql.matches = nextMatches;
      for (const cb of [...listeners]) {
        cb({ matches: nextMatches, media: mql.media } as MediaQueryListEvent);
      }
    },
  };
  return {
    mql,
    matchMedia: vi.fn(() => mql as unknown as MediaQueryList),
  };
}

let originalMatchMedia: typeof window.matchMedia | undefined;

beforeEach(() => {
  originalMatchMedia = window.matchMedia;
  delete document.documentElement.dataset.theme;
  delete document.documentElement.dataset.themePref;
});

afterEach(() => {
  cleanup();
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: originalMatchMedia,
  });
  vi.restoreAllMocks();
});

function ThemeConsumer() {
  const { preference, resolved, setTheme } = useTheme();
  return (
    <div>
      <span data-testid="theme-pref">{preference}</span>
      <span data-testid="theme-resolved">{resolved}</span>
      <button type="button" onClick={() => setTheme("system")}>
        system
      </button>
      <button type="button" onClick={() => setTheme("dark")}>
        dark
      </button>
      <button type="button" onClick={() => setTheme("light")}>
        light
      </button>
    </div>
  );
}

describe("ThemeProvider and theme helpers (M4-40)", () => {
  it("tracks live matchMedia change events when preference is 'system' and cleans up on unmount", () => {
    const { mql, matchMedia } = createFakeMatchMedia(false);
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: matchMedia,
    });
    document.documentElement.dataset.themePref = "system";

    const { unmount } = render(
      <ThemeProvider persistLocal={false}>
        <ThemeConsumer />
      </ThemeProvider>,
    );

    expect(screen.getByTestId("theme-pref").textContent).toBe("system");
    expect(screen.getByTestId("theme-resolved").textContent).toBe("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");

    // OS switches to light mode -> resolved theme updates live.
    act(() => {
      mql.dispatchChange(true);
    });
    expect(screen.getByTestId("theme-resolved").textContent).toBe("light");
    expect(document.documentElement.dataset.theme).toBe("light");

    // Switching back to dark mode -> resolved theme updates live.
    act(() => {
      mql.dispatchChange(false);
    });
    expect(screen.getByTestId("theme-resolved").textContent).toBe("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");

    // Explicit "light" preference ignores OS media changes.
    act(() => {
      screen.getByText("light").click();
    });
    expect(screen.getByTestId("theme-resolved").textContent).toBe("light");
    act(() => {
      mql.dispatchChange(false);
    });
    expect(screen.getByTestId("theme-resolved").textContent).toBe("light");

    unmount();
    expect(mql.removeEventListener).toHaveBeenCalledWith(
      "change",
      expect.any(Function),
    );
  });

  it("throws when useTheme() is called outside ThemeProvider", () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(() => render(<ThemeConsumer />)).toThrow(
        "useTheme must be used within a ThemeProvider",
      );
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it("applies theme to documentElement cleanly when localStorage.setItem throws SecurityError", () => {
    const setItemSpy = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new DOMException("Storage access denied", "SecurityError");
      });

    const resolved = applyThemeToDocument("light", { persistLocal: true });

    expect(setItemSpy).toHaveBeenCalled();
    expect(resolved).toBe("light");
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(document.documentElement.dataset.themePref).toBe("light");
  });
});
