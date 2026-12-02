// @vitest-environment jsdom
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { describe, expect, it, vi } from "vitest";
import {
  COMPLETION_IDENT_VALID_FOR,
  COMPLETION_PATH_VALID_FOR,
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
      view.dispatch({
        changes: { from: 32, to: 32, insert: "," },
        selection: { anchor: 33 },
      });
      await vi.waitFor(() => {
        expect(provider.signatureHelp).toHaveBeenCalledTimes(1);
      });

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
      await vi.waitFor(() => {
        expect(
          host.querySelector('[data-testid="cm-signature-help"]'),
        ).not.toBeNull();
      });

      // Trigger a second in-flight request (e.g. typing a space), then press Escape before it resolves.
      view.dispatch({
        changes: { from: 33, to: 33, insert: " " },
        selection: { anchor: 34 },
      });
      await vi.waitFor(() => {
        expect(provider.signatureHelp).toHaveBeenCalledTimes(2);
      });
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
      await new Promise((r) => setTimeout(r, 20));
      expect(
        host.querySelector('[data-testid="cm-signature-help"]'),
      ).toBeNull();

      // Subsequent normal typing inside the same call keeps signature help dismissed.
      view.dispatch({
        changes: { from: 34, to: 34, insert: "2" },
        selection: { anchor: 35 },
      });
      await new Promise((r) => setTimeout(r, 120));
      expect(provider.signatureHelp).toHaveBeenCalledTimes(2);
      expect(
        host.querySelector('[data-testid="cm-signature-help"]'),
      ).toBeNull();

      // Backspacing back onto `,` (deleting `" 2"`) must also stay dismissed (not a `,` insertion).
      view.dispatch({
        changes: { from: 33, to: 35, insert: "" },
        selection: { anchor: 33 },
      });
      await new Promise((r) => setTimeout(r, 120));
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
      await vi.waitFor(() => {
        expect(provider.signatureHelp).toHaveBeenCalledTimes(3);
      });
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
      await vi.waitFor(() => {
        expect(
          host.querySelector('[data-testid="cm-signature-help"]'),
        ).not.toBeNull();
      });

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
      await vi.waitFor(() => {
        expect(provider.signatureHelp).toHaveBeenCalledTimes(4);
      });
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
      await vi.waitFor(() => {
        expect(
          host.querySelector('[data-testid="cm-signature-help"]'),
        ).not.toBeNull();
      });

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
      await vi.waitFor(() => {
        expect(provider.signatureHelp).toHaveBeenCalledTimes(5);
      });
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
      await vi.waitFor(() => {
        expect(
          host.querySelector('[data-testid="cm-signature-help"]'),
        ).not.toBeNull();
      });
    } finally {
      view.destroy();
      host.remove();
    }
  });
});
