// @vitest-environment jsdom
import {
  acceptCompletion,
  completionStatus,
  startCompletion,
} from "@codemirror/autocomplete";
import { Compartment, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { describe, expect, it, vi } from "vitest";
import { RuntimeError } from "../../runtime/errors.ts";
import {
  COMPLETION_IDENT_VALID_FOR,
  COMPLETION_PATH_VALID_FOR,
  clearDsIdePopups,
  createDsIdeExtensions,
  hasSnippetPlaceholders,
  isInsideOpenCall,
  lspSnippetToCmSnippet,
  shouldTriggerAutoComplete,
  type EditorIdeProvider,
} from "../cmIde.ts";

describe("lspSnippetToCmSnippet & hasSnippetPlaceholders", () => {
  it("converts LSP tabstops and placeholders to CodeMirror 6 snippet format", () => {
    expect(hasSnippetPlaceholders("strlen($0)")).toBe(true);
    expect(hasSnippetPlaceholders("let ${1:name} = $0")).toBe(true);
    expect(hasSnippetPlaceholders("count()")).toBe(false);

    expect(lspSnippetToCmSnippet("strlen($0)")).toBe("strlen(${0})");
    expect(lspSnippetToCmSnippet("let ${1:name} = $0")).toBe(
      "let ${1:name} = ${0}",
    );
    expect(lspSnippetToCmSnippet("read_csv('$1')")).toBe("read_csv('${1}')");
    expect(lspSnippetToCmSnippet("kind = ${1:inner} ")).toBe(
      "kind = ${1:inner} ",
    );
    expect(lspSnippetToCmSnippet("title = $0")).toBe("title = ${0}");
    expect(lspSnippetToCmSnippet("literal {braces} $0")).toBe(
      "literal \\{braces\\} ${0}",
    );
  });
});

describe("shouldTriggerAutoComplete", () => {
  it("always triggers on explicit invocation and triggers on words, delimiters, and table keywords", () => {
    expect(shouldTriggerAutoComplete("", true)).toBe(true);
    expect(shouldTriggerAutoComplete("   ", true)).toBe(true);

    // Implicit typing triggers
    expect(shouldTriggerAutoComplete("fr", false)).toBe(true);
    expect(shouldTriggerAutoComplete("from ", false)).toBe(true);
    expect(shouldTriggerAutoComplete("from '", false)).toBe(true);
    expect(shouldTriggerAutoComplete("from 'data/", false)).toBe(true);
    expect(shouldTriggerAutoComplete("from 'orders.csv' | ", false)).toBe(true);
    expect(shouldTriggerAutoComplete("from 'orders.csv' | project-a", false)).toBe(
      true,
    );
    expect(
      shouldTriggerAutoComplete("from 'orders.csv' | join 'c.csv' on $left.", false),
    ).toBe(true);
    expect(shouldTriggerAutoComplete("from read_csv(", false)).toBe(true);
    expect(shouldTriggerAutoComplete("from 'orders.csv' | join kind = ", false)).toBe(
      true,
    );
    expect(shouldTriggerAutoComplete("from ['my", false)).toBe(true);
    expect(shouldTriggerAutoComplete("from ['a[0]'", false)).toBe(true);
    expect(shouldTriggerAutoComplete("from ['a\\'b", false)).toBe(true);
    expect(shouldTriggerAutoComplete('from ["my', false)).toBe(true);
    expect(shouldTriggerAutoComplete('from ["a\\"b', false)).toBe(true);

    // Non-triggers to avoid noisy popups
    expect(shouldTriggerAutoComplete("", false)).toBe(false);
    expect(shouldTriggerAutoComplete("from 'orders.csv' | where amount > 10 ", false)).toBe(
      false,
    );
    expect(shouldTriggerAutoComplete("from 'orders.csv' | extend x = strlen(", false)).toBe(
      false,
    );
  });

  it("keeps cached completion results valid across bracket-quoted identifiers and rejects path separators", () => {
    // Plain & bracket-quoted identifiers (including first `[`, escapes, literal `]`, and closed `['...']`)
    for (const sample of [
      "",
      "sales",
      "project-away",
      "$left",
      "[",
      "['",
      "['my",
      "['my'",
      "['my customers",
      "['my customers']",
      "['a[0]']",
      "['a\\'b",
      "['a\\'b']",
      '["',
      '["my"',
      '["my customers"]',
      '["a\\"b"]',
    ]) {
      expect(COMPLETION_IDENT_VALID_FOR.test(sample), sample).toBe(true);
    }

    for (const invalid of ["[0", "[0]", "['my'] ", "['my']x", "['my'x", "foo bar", "a.b"]) {
      expect(COMPLETION_IDENT_VALID_FOR.test(invalid), invalid).toBe(false);
    }

    // Quoted path segments invalidate on `/`, `\`, `'`, or `"`
    expect(COMPLETION_PATH_VALID_FOR.test("orders.csv")).toBe(true);
    expect(COMPLETION_PATH_VALID_FOR.test("data/")).toBe(false);
    expect(COMPLETION_PATH_VALID_FOR.test("data\\")).toBe(false);
    expect(COMPLETION_PATH_VALID_FOR.test("orders'")).toBe(false);
  });
});

describe("isInsideOpenCall", () => {
  it("detects cursors inside function call argument lists and ignores strings, comments, and grouping parens", () => {
    expect(isInsideOpenCall("from t | extend x = substring(a, ", 33)).toBe(true);
    expect(isInsideOpenCall("from t | extend x = strlen(substring(a, ))", 40)).toBe(
      true,
    );
    expect(isInsideOpenCall("from t | extend x = strlen(a)", 29)).toBe(false);
    expect(isInsideOpenCall("from t | where (a > 1", 21)).toBe(false);
    expect(isInsideOpenCall("from t | where s == 'strlen(abc", 31)).toBe(false);
    expect(isInsideOpenCall("from t | where s == @\"strlen(abc", 32)).toBe(
      false,
    );
    expect(isInsideOpenCall("// strlen(abc", 13)).toBe(false);
    expect(isInsideOpenCall("/* strlen(abc */ from t", 23)).toBe(false);
  });
});

describe("createDsIdeExtensions — signature help lifecycle", () => {
  it("queries signatureHelp inside open calls and renders active parameter with overload pager", async () => {
    // jsdom lacks `Range.prototype.getClientRects` used by CodeMirror tooltip measurement.
    if (!Range.prototype.getClientRects) {
      Range.prototype.getClientRects = () =>
        ({
          length: 0,
          item: () => null,
          [Symbol.iterator]: function* () {},
        }) as unknown as DOMRectList;
    }
    if (!Range.prototype.getBoundingClientRect) {
      Range.prototype.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0);
    }

    const provider: EditorIdeProvider = {
      complete: vi.fn(async () => ({ from: 0, to: 0, items: [] })),
      hover: vi.fn(async () => null),
      signatureHelp: vi.fn(async () => ({
        signatures: [
          {
            label: "round(x: real[, digits: integer]) -> real",
            documentation: "Rounds `x` to `digits` decimal places.",
            parameters: [
              { label: "x: real", start: 6, end: 13 },
              { label: "digits: integer", start: 16, end: 31 },
            ],
            activeParameter: 1,
          },
          {
            label: "round(x: long) -> long",
            documentation: "Returns `x` unchanged.",
            parameters: [{ label: "x: long", start: 6, end: 13 }],
          },
        ],
        activeSignature: 0,
        activeParameter: 1,
      })),
    };

    const host = document.createElement("div");
    document.body.appendChild(host);
    const view = new EditorView({
      state: EditorState.create({
        doc: "from t | extend r = round(amount",
        selection: { anchor: 32 },
        extensions: [createDsIdeExtensions({ current: provider })],
      }),
      parent: host,
    });

    try {
      view.focus();
      // Typing `,` triggers signature help immediately.
      view.dispatch({
        changes: { from: 32, to: 32, insert: "," },
        selection: { anchor: 33 },
      });

      await vi.waitFor(() => {
        expect(provider.signatureHelp).toHaveBeenCalledTimes(1);
        expect(
          host.querySelector('[data-testid="cm-signature-help"]'),
        ).not.toBeNull();
      });

      const activeParam = host.querySelector(
        '[data-testid="cm-signature-active-param"]',
      );
      expect(activeParam?.textContent).toBe("digits: integer");
      expect(host.querySelector(".cm-ds-sig-pager-count")?.textContent).toBe(
        "1/2",
      );

      // Click next overload button -> switches to 2/2.
      const nextBtn = host.querySelector(
        'button[aria-label="Next signature"]',
      ) as HTMLButtonElement;
      expect(nextBtn).not.toBeNull();
      nextBtn.click();
      expect(host.querySelector(".cm-ds-sig-pager-count")?.textContent).toBe(
        "2/2",
      );
      expect(host.querySelector(".cm-ds-sig-label")?.textContent).toBe(
        "round(x: long) -> long",
      );

      // Typing `)` closes the call and clears the tooltip without a network call.
      view.dispatch({
        changes: { from: 33, to: 33, insert: " 2)" },
        selection: { anchor: 36 },
      });
      await vi.waitFor(() => {
        expect(
          host.querySelector('[data-testid="cm-signature-help"]'),
        ).toBeNull();
      });
    } finally {
      view.destroy();
      host.remove();
    }
  });

  it("cancels in-flight signature help when dismissed with Escape", async () => {
    type SigResult = Awaited<ReturnType<EditorIdeProvider["signatureHelp"]>>;
    let resolveInFlight: ((value: SigResult) => void) | null = null;
    let receivedSignal: AbortSignal | undefined;
    const provider: EditorIdeProvider = {
      complete: vi.fn(async () => ({ from: 0, to: 0, items: [] })),
      hover: vi.fn(async () => null),
      signatureHelp: vi.fn(
        (_offset, _doc, signal) =>
          new Promise<SigResult>((resolve) => {
            receivedSignal = signal;
            resolveInFlight = resolve;
          }),
      ),
    };

    const host = document.createElement("div");
    let view: EditorView | undefined;
    vi.useFakeTimers();

    try {
      document.body.appendChild(host);
      view = new EditorView({
        state: EditorState.create({
          doc: "from t | extend r = round(amount",
          selection: { anchor: 32 },
          extensions: [createDsIdeExtensions({ current: provider })],
        }),
        parent: host,
      });

      view.focus();
      view.dispatch({
        changes: { from: 32, to: 32, insert: "," },
        selection: { anchor: 33 },
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(provider.signatureHelp).toHaveBeenCalledTimes(1);

      // Resolve first response so the tooltip opens, then trigger a second in-flight request.
      resolveInFlight!({
        signatures: [
          {
            label: "round(x: real[, digits: integer]) -> real",
            parameters: [
              { label: "x: real", start: 6, end: 13 },
              { label: "digits: integer", start: 16, end: 31 },
            ],
            activeParameter: 1,
          },
        ],
        activeSignature: 0,
        activeParameter: 1,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(
        host.querySelector('[data-testid="cm-signature-help"]'),
      ).not.toBeNull();

      // Trigger a second in-flight request (e.g. typing a space), then press Escape before it resolves.
      view.dispatch({
        changes: { from: 33, to: 33, insert: " " },
        selection: { anchor: 34 },
      });
      await vi.advanceTimersByTimeAsync(100);
      expect(provider.signatureHelp).toHaveBeenCalledTimes(2);
      expect(receivedSignal?.aborted).toBe(false);

      view.contentDOM.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
      expect(receivedSignal?.aborted).toBe(true);
      expect(
        host.querySelector('[data-testid="cm-signature-help"]'),
      ).toBeNull();

      // Even if the stale promise resolves anyway, the dismissed tooltip stays closed.
      resolveInFlight!({
        signatures: [
          {
            label: "round(x: real[, digits: integer]) -> real",
            parameters: [],
          },
        ],
        activeSignature: 0,
      });
      await vi.advanceTimersByTimeAsync(50);
      expect(
        host.querySelector('[data-testid="cm-signature-help"]'),
      ).toBeNull();

      // Subsequent normal typing inside the same call keeps signature help dismissed.
      view.dispatch({
        changes: { from: 34, to: 34, insert: "2" },
        selection: { anchor: 35 },
      });
      await vi.advanceTimersByTimeAsync(200);
      expect(provider.signatureHelp).toHaveBeenCalledTimes(2);
      expect(
        host.querySelector('[data-testid="cm-signature-help"]'),
      ).toBeNull();

      // Backspacing back onto `,` (deleting `" 2"`) must also stay dismissed (not a `,` insertion).
      view.dispatch({
        changes: { from: 33, to: 35, insert: "" },
        selection: { anchor: 33 },
      });
      await vi.advanceTimersByTimeAsync(200);
      expect(provider.signatureHelp).toHaveBeenCalledTimes(2);
      expect(
        host.querySelector('[data-testid="cm-signature-help"]'),
      ).toBeNull();

      // Manual re-trigger (Ctrl-Shift-Space) at the same cursor position clears `dismissed` and reopens.
      view.contentDOM.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: " ",
          code: "Space",
          ctrlKey: true,
          shiftKey: true,
          bubbles: true,
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(provider.signatureHelp).toHaveBeenCalledTimes(3);
      resolveInFlight!({
        signatures: [
          {
            label: "round(x: real[, digits: integer]) -> real",
            parameters: [
              { label: "x: real", start: 6, end: 13 },
              { label: "digits: integer", start: 16, end: 31 },
            ],
          },
        ],
        activeSignature: 0,
        activeParameter: 1,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(
        host.querySelector('[data-testid="cm-signature-help"]'),
      ).not.toBeNull();

      // Dismiss, then leave the call in its own transaction (typing ` 2)`) so `!isInsideOpenCall`
      // clears `dismissed`, then move cursor back inside the call without typing `(` or `,`.
      view.contentDOM.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
      expect(
        host.querySelector('[data-testid="cm-signature-help"]'),
      ).toBeNull();

      view.dispatch({
        changes: { from: 33, to: 33, insert: " 2)" },
        selection: { anchor: 36 }, // cursor is now outside the call
      });
      view.dispatch({
        selection: { anchor: 35 }, // move back inside `round(amount, 2|)`
      });
      await vi.advanceTimersByTimeAsync(100);
      expect(provider.signatureHelp).toHaveBeenCalledTimes(4);
      resolveInFlight!({
        signatures: [
          {
            label: "round(x: real[, digits: integer]) -> real",
            parameters: [
              { label: "x: real", start: 6, end: 13 },
              { label: "digits: integer", start: 16, end: 31 },
            ],
          },
        ],
        activeSignature: 0,
        activeParameter: 1,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(
        host.querySelector('[data-testid="cm-signature-help"]'),
      ).not.toBeNull();

      // Dismiss again, then insert `,` inside the call -> explicitly clears `dismissed` and reopens.
      view.contentDOM.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
      expect(
        host.querySelector('[data-testid="cm-signature-help"]'),
      ).toBeNull();

      view.dispatch({
        changes: { from: 35, to: 35, insert: "," },
        selection: { anchor: 36 },
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(provider.signatureHelp).toHaveBeenCalledTimes(5);
      resolveInFlight!({
        signatures: [
          {
            label: "round(x: real[, digits: integer]) -> real",
            parameters: [
              { label: "x: real", start: 6, end: 13 },
              { label: "digits: integer", start: 16, end: 31 },
            ],
          },
        ],
        activeSignature: 0,
        activeParameter: 1,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(
        host.querySelector('[data-testid="cm-signature-help"]'),
      ).not.toBeNull();
    } finally {
      view?.destroy();
      host.remove();
      vi.useRealTimers();
    }
  });
});

function ensureJsdomRangeRects(): void {
  if (!Range.prototype.getClientRects) {
    Range.prototype.getClientRects = () =>
      ({
        length: 0,
        item: () => null,
        [Symbol.iterator]: function* () {},
      }) as unknown as DOMRectList;
  }
  if (!Range.prototype.getBoundingClientRect) {
    Range.prototype.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0);
  }
}

function triggerHoverAt(view: EditorView, pos: number): void {
  vi.spyOn(view, "posAtCoords").mockReturnValue(pos);
  vi.spyOn(view, "coordsAtPos").mockReturnValue({
    left: 20,
    right: 28,
    top: 0,
    bottom: 20,
  });
  vi.spyOn(view, "coordsForChar").mockReturnValue({
    left: 20,
    right: 28,
    top: 0,
    bottom: 20,
  });
  const lineEl = view.contentDOM.querySelector(".cm-line") ?? view.contentDOM;
  lineEl.dispatchEvent(
    new MouseEvent("mousemove", { clientX: 22, clientY: 10, bubbles: true }),
  );
}

describe("createDsIdeExtensions — resilience, retrigger, snippets, sanitization, and inert mode (M4-40)", () => {
  it("survives HTTP 500, timeout, and abort rejections across completion, hover, and signatureHelp", async () => {
    ensureJsdomRangeRects();

    const errors = [
      new RuntimeError("server_error", "Internal server error", { status: 500 }),
      new RuntimeError("timeout", "Request timed out"),
      new RuntimeError("aborted", "Aborted"),
    ];

    let completeIdx = 0;
    let hoverIdx = 0;
    let sigIdx = 0;
    let abortedSignal: AbortSignal | undefined;

    const provider: EditorIdeProvider = {
      complete: vi.fn<EditorIdeProvider["complete"]>((_offset, _doc, signal) => {
        if (completeIdx < errors.length) {
          const err = errors[completeIdx++]!;
          return Promise.reject(err);
        }
        // 4th call stays pending so we can verify doc-change aborts it.
        abortedSignal = signal;
        return new Promise(() => {});
      }),
      hover: vi.fn<EditorIdeProvider["hover"]>(() => {
        const err = errors[hoverIdx++ % errors.length]!;
        return Promise.reject(err);
      }),
      signatureHelp: vi.fn<EditorIdeProvider["signatureHelp"]>(() => {
        const err = errors[sigIdx++ % errors.length]!;
        return Promise.reject(err);
      }),
    };

    const host = document.createElement("div");
    document.body.appendChild(host);
    const view = new EditorView({
      state: EditorState.create({
        doc: "from t | extend x = round(amount",
        selection: { anchor: 32 },
        extensions: [createDsIdeExtensions({ current: provider })],
      }),
      parent: host,
    });

    try {
      view.focus();

      // 1. Completion survives 500, timeout, and aborted rejections without stuck popups.
      for (let i = 0; i < 3; i += 1) {
        startCompletion(view);
        await vi.waitFor(() => {
          expect(provider.complete).toHaveBeenCalledTimes(i + 1);
        });
        await vi.waitFor(() => {
          expect(completionStatus(view.state)).toBeNull();
        });
      }

      // 2. Editing the document aborts an in-flight completion request.
      vi.mocked(provider.signatureHelp).mockClear();
      sigIdx = 0;
      startCompletion(view);
      await vi.waitFor(() => {
        expect(provider.complete).toHaveBeenCalledTimes(4);
      });
      expect(abortedSignal?.aborted).toBe(false);
      view.dispatch({
        changes: { from: 32, to: 32, insert: "," },
        selection: { anchor: 33 },
      });
      expect(abortedSignal?.aborted).toBe(true);

      // 3. Signature help survives 500, timeout, and abort rejections.
      await vi.waitFor(() => {
        expect(provider.signatureHelp).toHaveBeenCalledTimes(1);
      });
      view.dispatch({
        changes: { from: 33, to: 33, insert: " 1," },
        selection: { anchor: 36 },
      });
      await vi.waitFor(() => {
        expect(provider.signatureHelp).toHaveBeenCalledTimes(2);
      });
      view.dispatch({
        changes: { from: 36, to: 36, insert: "," },
        selection: { anchor: 37 },
      });
      await vi.waitFor(() => {
        expect(provider.signatureHelp).toHaveBeenCalledTimes(3);
      });
      expect(host.querySelector('[data-testid="cm-signature-help"]')).toBeNull();

      // 4. Hover survives 500 / timeout / abort rejections without rendering a tooltip.
      vi.useFakeTimers();
      try {
        triggerHoverAt(view, 5);
        await vi.advanceTimersByTimeAsync(500);
        expect(provider.hover).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(50);
        expect(host.querySelector('[data-testid="cm-hover-tooltip"]')).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    } finally {
      view.destroy();
      host.remove();
    }
  });

  it("retriggers completion on folder selection (retrigger: true) for drilldown", async () => {
    ensureJsdomRangeRects();

    const provider: EditorIdeProvider = {
      complete: vi.fn<EditorIdeProvider["complete"]>(async (offset, docText) => {
        if (docText.endsWith("data/'")) {
          return {
            from: offset,
            to: offset,
            items: [
              {
                label: "orders.csv",
                kind: "file",
                insertText: "orders.csv",
              },
            ],
          };
        }
        return {
          from: offset,
          to: offset,
          items: [
            {
              label: "data/",
              kind: "folder",
              insertText: "data/",
              retrigger: true,
            },
          ],
        };
      }),
      hover: vi.fn<EditorIdeProvider["hover"]>(async () => null),
      signatureHelp: vi.fn<EditorIdeProvider["signatureHelp"]>(async () => null),
    };

    const host = document.createElement("div");
    document.body.appendChild(host);
    const view = new EditorView({
      state: EditorState.create({
        doc: "from ''",
        selection: { anchor: 6 },
        extensions: [createDsIdeExtensions({ current: provider })],
      }),
      parent: host,
    });

    try {
      view.focus();
      startCompletion(view);

      await vi.waitFor(() => {
        expect(completionStatus(view.state)).toBe("active");
      });
      expect(provider.complete).toHaveBeenCalledTimes(1);

      // Accept the folder item (`retrigger: true`) -> inserts "data/" and automatically re-queries.
      expect(acceptCompletion(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("from 'data/'");

      await vi.waitFor(() => {
        expect(provider.complete).toHaveBeenCalledTimes(2);
        expect(completionStatus(view.state)).toBe("active");
      });
      expect(host.textContent).toContain("orders.csv");
    } finally {
      view.destroy();
      host.remove();
    }
  });

  it("inserts LSP snippet completions with active CodeMirror tabstop selections", async () => {
    ensureJsdomRangeRects();

    const provider: EditorIdeProvider = {
      complete: vi.fn<EditorIdeProvider["complete"]>(async (offset) => ({
        from: 0,
        to: offset,
        items: [
          {
            label: "let",
            kind: "keyword",
            insertText: "let ${1:name} = $0",
            snippet: true,
          },
        ],
      })),
      hover: vi.fn<EditorIdeProvider["hover"]>(async () => null),
      signatureHelp: vi.fn<EditorIdeProvider["signatureHelp"]>(async () => null),
    };

    const host = document.createElement("div");
    document.body.appendChild(host);
    const view = new EditorView({
      state: EditorState.create({
        doc: "le",
        selection: { anchor: 2 },
        extensions: [createDsIdeExtensions({ current: provider })],
      }),
      parent: host,
    });

    try {
      view.focus();
      startCompletion(view);
      await vi.waitFor(() => {
        expect(completionStatus(view.state)).toBe("active");
      });

      expect(acceptCompletion(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("let name = ");
      // First tabstop `${1:name}` is selected for immediate overwrite.
      const sel = view.state.selection.main;
      expect(view.state.doc.sliceString(sel.from, sel.to)).toBe("name");
    } finally {
      view.destroy();
      host.remove();
    }
  });

  it("sanitizes hostile Markdown in completion info, hover, and signature-help tooltips", async () => {
    ensureJsdomRangeRects();

    const hostileMd =
      '<script>alert("xss")</script>\n\n<img src="x" onerror="alert(2)"> [evil](javascript:alert(3)) **Safe doc**';

    const provider: EditorIdeProvider = {
      complete: vi.fn<EditorIdeProvider["complete"]>(async (offset) => ({
        from: 0,
        to: offset,
        items: [
          {
            label: "round",
            kind: "function",
            detail: "round(x: real) -> real",
            documentation: hostileMd,
          },
        ],
      })),
      hover: vi.fn<EditorIdeProvider["hover"]>(async () => ({
        contents: hostileMd,
        span: {
          cellIndex: 0,
          start: 0,
          end: 5,
          line: 1,
          column: 1,
          endLine: 1,
          endColumn: 6,
        },
      })),
      signatureHelp: vi.fn<EditorIdeProvider["signatureHelp"]>(async () => ({
        signatures: [
          {
            label: "round(x: real) -> real",
            documentation: hostileMd,
            parameters: [{ label: "x: real", start: 6, end: 13 }],
            activeParameter: 0,
          },
        ],
        activeSignature: 0,
        activeParameter: 0,
      })),
    };

    const host = document.createElement("div");
    document.body.appendChild(host);
    const view = new EditorView({
      state: EditorState.create({
        doc: "round",
        selection: { anchor: 5 },
        extensions: [createDsIdeExtensions({ current: provider })],
      }),
      parent: host,
    });

    const assertSanitized = (el: Element | null) => {
      expect(el).not.toBeNull();
      expect(el!.querySelector("script")).toBeNull();
      expect(el!.querySelector("img")).toBeNull();
      expect(el!.innerHTML).not.toContain("javascript:");
      expect(el!.innerHTML).not.toContain("onerror");
      expect(el!.querySelector("strong")?.textContent).toBe("Safe doc");
    };

    try {
      view.focus();

      // 1. Completion info panel
      startCompletion(view);
      await vi.waitFor(() => {
        expect(host.querySelector('[data-testid="cm-completion-info"]')).not.toBeNull();
      });
      assertSanitized(host.querySelector('[data-testid="cm-completion-info"]'));

      // 2. Signature help tooltip
      view.dispatch({
        changes: { from: 5, to: 5, insert: "(" },
        selection: { anchor: 6 },
      });
      await vi.waitFor(() => {
        expect(host.querySelector('[data-testid="cm-signature-help"]')).not.toBeNull();
      });
      assertSanitized(host.querySelector('[data-testid="cm-signature-help"]'));

      // 3. Hover tooltip
      triggerHoverAt(view, 2);
      await vi.waitFor(
        () => {
          expect(host.querySelector('[data-testid="cm-hover-tooltip"]')).not.toBeNull();
        },
        { timeout: 1_500 },
      );
      assertSanitized(host.querySelector('[data-testid="cm-hover-tooltip"]'));
    } finally {
      view.destroy();
      host.remove();
    }
  });

  it("clears popups with clearDsIdePopups and stays inert when switching cell kind DataScript <-> Markdown", async () => {
    ensureJsdomRangeRects();

    const provider: EditorIdeProvider = {
      complete: vi.fn<EditorIdeProvider["complete"]>(async (offset) => ({
        from: offset,
        to: offset,
        items: [{ label: "amount", kind: "column" }],
      })),
      hover: vi.fn<EditorIdeProvider["hover"]>(async () => ({
        contents: "**amount**: `real`",
      })),
      signatureHelp: vi.fn<EditorIdeProvider["signatureHelp"]>(async () => ({
        signatures: [
          {
            label: "round(x: real) -> real",
            parameters: [{ label: "x: real", start: 6, end: 13 }],
            activeParameter: 0,
          },
        ],
        activeSignature: 0,
        activeParameter: 0,
      })),
    };

    const providerRef = { current: provider };
    const ideCompartment = new Compartment();

    const host = document.createElement("div");
    document.body.appendChild(host);
    const view = new EditorView({
      state: EditorState.create({
        doc: "from t | extend r = round",
        selection: { anchor: 25 },
        extensions: [ideCompartment.of(createDsIdeExtensions(providerRef, true))],
      }),
      parent: host,
    });

    try {
      view.focus();

      // Open signature help and autocomplete while in DataScript mode.
      view.dispatch({
        changes: { from: 25, to: 25, insert: "(" },
        selection: { anchor: 26 },
      });
      startCompletion(view);

      await vi.waitFor(() => {
        expect(completionStatus(view.state)).toBe("active");
        expect(host.querySelector('[data-testid="cm-signature-help"]')).not.toBeNull();
      });

      // Switch cell kind DataScript -> Markdown: clearDsIdePopups + reconfigure to inert mode.
      clearDsIdePopups(view);
      view.dispatch({
        effects: ideCompartment.reconfigure(
          createDsIdeExtensions(providerRef, false),
        ),
      });

      expect(completionStatus(view.state)).toBeNull();
      expect(host.querySelector('[data-testid="cm-signature-help"]')).toBeNull();

      vi.mocked(provider.complete).mockClear();
      vi.mocked(provider.hover).mockClear();
      vi.mocked(provider.signatureHelp).mockClear();

      // Typing DataScript triggers in Markdown (inert) mode must not invoke any IDE provider.
      vi.useFakeTimers();
      try {
        view.dispatch({
          changes: { from: 26, to: 26, insert: "a, " },
          selection: { anchor: 29 },
        });
        startCompletion(view);
        await vi.advanceTimersByTimeAsync(200);
      } finally {
        vi.useRealTimers();
      }

      expect(provider.complete).not.toHaveBeenCalled();
      expect(provider.signatureHelp).not.toHaveBeenCalled();
      expect(completionStatus(view.state)).toBeNull();
      expect(host.querySelector('[data-testid="cm-signature-help"]')).toBeNull();

      // Switch cell kind Markdown -> DataScript: IDE features resume cleanly.
      view.dispatch({
        effects: ideCompartment.reconfigure(
          createDsIdeExtensions(providerRef, true),
        ),
      });
      view.dispatch({
        changes: { from: 29, to: 29, insert: "," },
        selection: { anchor: 30 },
      });
      startCompletion(view);

      await vi.waitFor(() => {
        expect(provider.complete).toHaveBeenCalledTimes(1);
        expect(provider.signatureHelp).toHaveBeenCalledTimes(1);
        expect(completionStatus(view.state)).toBe("active");
        expect(host.querySelector('[data-testid="cm-signature-help"]')).not.toBeNull();
      });
    } finally {
      view.destroy();
      host.remove();
    }
  });
});
