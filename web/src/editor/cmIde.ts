import {
  acceptCompletion,
  autocompletion,
  closeCompletion,
  completionStatus,
  snippet,
  type Completion,
  type CompletionContext,
  type CompletionResult,
} from "@codemirror/autocomplete";
import {
  StateEffect,
  StateField,
  type ChangeDesc,
  type Extension,
} from "@codemirror/state";
import {
  EditorView,
  hoverTooltip,
  keymap,
  showTooltip,
  ViewPlugin,
  type Tooltip,
  type ViewUpdate,
} from "@codemirror/view";
import { renderSanitizedMarkdown } from "../components/markdown/sanitizeMarkdown.ts";
import { isRuntimeError } from "../runtime/errors.ts";
import type {
  CompletionItem,
  CompletionItemKind,
  CompletionResponse,
  HoverResponse,
  SignatureHelpResponse,
} from "../runtime/types.ts";

/**
 * Abstract IDE provider supplied by the workspace shell to a DataScript CodeMirror 6 editor.
 * Always receives the editor's live document text alongside the UTF-16 `offset` so the server
 * analyzes the exact text the user is editing.
 */
export interface EditorIdeProvider {
  complete(
    offset: number,
    docText: string,
    signal?: AbortSignal,
  ): Promise<CompletionResponse>;
  hover(
    offset: number,
    docText: string,
    signal?: AbortSignal,
  ): Promise<HoverResponse | null>;
  signatureHelp(
    offset: number,
    docText: string,
    signal?: AbortSignal,
  ): Promise<SignatureHelpResponse | null>;
}

/** Mutable ref box so the CodeMirror extension always calls the latest provider without reconfiguring. */
export interface IdeProviderRef {
  current: EditorIdeProvider | null;
}

interface DsCompletion extends Completion {
  readonly dsKind: CompletionItemKind;
  readonly retrigger?: boolean;
}

const KIND_BADGE_LABELS: Readonly<Record<CompletionItemKind, string>> = {
  column: "col",
  property: "prop",
  value: "val",
  table: "tbl",
  variable: "var",
  function: "fn",
  operator: "op",
  keyword: "kw",
  file: "file",
  folder: "dir",
};

// ---------------------------------------------------------------------------
// LSP snippet → CodeMirror 6 snippet conversion
// ---------------------------------------------------------------------------

/** Returns `true` if `template` contains an LSP tabstop (`$0`, `$1`, `${1:name}`). */
export function hasSnippetPlaceholders(template: string): boolean {
  return /\$(?:\d+|\{\d+(?::[^}]*)?\})/.test(template);
}

/**
 * Converts an LSP snippet template (as emitted by `datascript_compiler::ide::complete`, e.g.
 * `strlen($0)`, `let ${1:name} = $0`, `read_csv('$1')`) into CodeMirror 6's `snippet()` format,
 * escaping any literal `{` or `}` outside placeholders.
 */
export function lspSnippetToCmSnippet(template: string): string {
  let out = "";
  let i = 0;
  while (i < template.length) {
    const ch = template[i]!;
    if (ch === "\\" && i + 1 < template.length) {
      const next = template[i + 1]!;
      if (next === "$" || next === "{" || next === "}" || next === "\\") {
        out += next === "{" || next === "}" ? `\\${next}` : next;
        i += 2;
        continue;
      }
    }
    if (ch === "$") {
      // `${n}` or `${n:default}`
      if (template[i + 1] === "{") {
        const closeIdx = template.indexOf("}", i + 2);
        if (closeIdx !== -1) {
          const inner = template.slice(i + 2, closeIdx);
          if (/^\d+(?::.*)?$/.test(inner)) {
            out += `\${${inner}}`;
            i = closeIdx + 1;
            continue;
          }
        }
      }
      // Bare `$0`, `$1`, ...
      const digitMatch = /^\$(\d+)/.exec(template.slice(i));
      if (digitMatch) {
        out += `\${${digitMatch[1]}}`;
        i += digitMatch[0].length;
        continue;
      }
    }
    if (ch === "{" || ch === "}") {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
    i += 1;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Local trigger & call-context scanners
// ---------------------------------------------------------------------------

// Trigger patterns when typing implicitly (not Ctrl+Space).
const IMPLICIT_WORD_RE =
  /(?:\[(?:'(?:\\.|[^'\\])*|"(?:\\.|[^"\\])*)|[A-Za-z_][A-Za-z0-9_-]*)$/;
const IMPLICIT_TRIGGER_PUNCT_RE =
  /(?:\|\s*|\.|\/|['"]|(?:kind|header|delimiter|quote|escape|format|null_value|legend|xcolumn|ycolumns|series|title|xtitle|ytitle)\s*=\s*|read_[a-z]+\(\s*|with\s*\(\s*)$/;
const IMPLICIT_KEYWORD_SPACE_RE =
  /(?:^|[;(\s])(?:from|join|union|where|project|extend|summarize|render|project-away|distinct|by|on)\s$/;

/**
 * `validFor` filter regexes returned to `@codemirror/autocomplete`:
 * - Quoted file paths re-query on `/`, `\`, or quote boundaries.
 * - Identifiers preserve the cached list across bare `[` and bracket-quoted `['...']` / `["..."]`
 *   typing (including escaped quotes, literal `]`, and editing inside an already-closed quoted
 *   identifier), while invalidating on indexing like `[0` or trailing text after `']`.
 */
export const COMPLETION_PATH_VALID_FOR = /^[^/\\'"]*$/;
export const COMPLETION_IDENT_VALID_FOR =
  /^(?:\[(?:'(?:\\.|[^'\\])*(?:'\]?)?|"(?:\\.|[^"\\])*(?:"\]?)?)?|[A-Za-z0-9_$-]*)$/;

/**
 * Decides whether implicit typing at `pos` should invoke `POST /api/complete`. Explicit triggers
 * (`Ctrl+Space` or folder `activateOnCompletion`) always bypass this check.
 */
export function shouldTriggerAutoComplete(
  lineBeforeCursor: string,
  explicit: boolean,
): boolean {
  if (explicit) {
    return true;
  }
  return (
    IMPLICIT_WORD_RE.test(lineBeforeCursor) ||
    IMPLICIT_TRIGGER_PUNCT_RE.test(lineBeforeCursor) ||
    IMPLICIT_KEYWORD_SPACE_RE.test(lineBeforeCursor)
  );
}

const NON_CALL_PAREN_KEYWORDS = new Set([
  "where",
  "and",
  "or",
  "not",
  "in",
  "between",
  "with",
  "from",
  "join",
  "union",
  "let",
  "by",
  "on",
  "project",
  "extend",
  "summarize",
  "sort",
  "order",
  "top",
  "take",
  "limit",
]);

/**
 * Fast lexical check for whether UTF-16 `pos` in `doc` lies inside an open `(...)` argument list
 * of a function call (ignoring parentheses inside string literals and comments). Prevents
 * unnecessary `/api/signature-help` network calls while editing outside calls.
 */
export function isInsideOpenCall(doc: string, pos: number): boolean {
  const limit = Math.max(0, Math.min(pos, doc.length));
  const parenStack: boolean[] = [];
  let i = 0;

  while (i < limit) {
    const ch = doc[i]!;
    const next = i + 1 < limit ? doc[i + 1] : "";

    // Line comment `// ...`
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < limit && doc[i] !== "\n" && doc[i] !== "\r") {
        i += 1;
      }
      continue;
    }

    // Block comment `/* ... */`
    if (ch === "/" && next === "*") {
      i += 2;
      while (i + 1 < limit && !(doc[i] === "*" && doc[i + 1] === "/")) {
        i += 1;
      }
      i = i + 1 < limit ? i + 2 : limit;
      continue;
    }

    // Verbatim string `@"..."` / `@'...'`
    if (ch === "@" && (next === '"' || next === "'")) {
      const quote = next;
      i += 2;
      while (i < limit) {
        if (doc[i] === quote) {
          if (i + 1 < limit && doc[i + 1] === quote) {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    // Standard single/double quoted string
    if (ch === "'" || ch === '"') {
      const quote = ch;
      i += 1;
      while (i < limit) {
        if (doc[i] === "\\" && i + 1 < limit) {
          i += 2;
          continue;
        }
        if (doc[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    if (ch === "(") {
      // Determine whether this `(` immediately follows a callee identifier (excluding keywords
      // like `where (`, `and (`, `in (`, `between (`, `with (`, `from (`).
      let j = i - 1;
      while (j >= 0 && /\s/.test(doc[j]!)) {
        j -= 1;
      }
      let looksLikeCall = false;
      if (j >= 0 && /[A-Za-z0-9_]/.test(doc[j]!)) {
        let wordStart = j;
        while (wordStart > 0 && /[A-Za-z0-9_]/.test(doc[wordStart - 1]!)) {
          wordStart -= 1;
        }
        const word = doc.slice(wordStart, j + 1).toLowerCase();
        looksLikeCall = !NON_CALL_PAREN_KEYWORDS.has(word);
      }
      parenStack.push(looksLikeCall);
      i += 1;
      continue;
    }

    if (ch === ")") {
      parenStack.pop();
      i += 1;
      continue;
    }

    i += 1;
  }

  return parenStack.some(Boolean);
}

// ---------------------------------------------------------------------------
// 1. Autocomplete extension
// ---------------------------------------------------------------------------

function toCodeMirrorCompletion(
  item: CompletionItem,
  index: number,
): DsCompletion {
  const sortText = String(index).padStart(5, "0");
  const showDetailInInfo = Boolean(
    item.detail && (item.documentation || item.detail.length > 28),
  );
  const hasInfo = Boolean(item.documentation || showDetailInInfo);
  const completion: DsCompletion = {
    label: item.label,
    sortText,
    type: item.kind,
    dsKind: item.kind,
    ...(item.retrigger ? { retrigger: true } : {}),
    ...(item.detail ? { detail: item.detail } : {}),
    ...(hasInfo
      ? {
          info: () => {
            const dom = document.createElement("div");
            dom.className = "cm-ds-completion-info";
            dom.setAttribute("data-testid", "cm-completion-info");
            if (showDetailInInfo && item.detail) {
              const detailEl = document.createElement("div");
              detailEl.className = "cm-ds-completion-info-detail";
              detailEl.textContent = item.detail;
              dom.appendChild(detailEl);
            }
            if (item.documentation) {
              const docEl = document.createElement("div");
              docEl.className = "cm-ds-markdown cm-ds-completion-info-doc";
              docEl.innerHTML = renderSanitizedMarkdown(item.documentation);
              dom.appendChild(docEl);
            }
            return dom;
          },
        }
      : {}),
  };

  if (item.snippet && item.insertText !== undefined) {
    if (hasSnippetPlaceholders(item.insertText)) {
      completion.apply = snippet(lspSnippetToCmSnippet(item.insertText));
    } else {
      completion.apply = item.insertText;
    }
  } else if (item.insertText !== undefined) {
    completion.apply = item.insertText;
  }

  return completion;
}

function createDsCompletionSource(providerRef: IdeProviderRef) {
  return async (
    context: CompletionContext,
  ): Promise<CompletionResult | null> => {
    const provider = providerRef.current;
    if (!provider) {
      return null;
    }

    const line = context.state.doc.lineAt(context.pos);
    const lineBefore = line.text.slice(0, context.pos - line.from);
    if (!shouldTriggerAutoComplete(lineBefore, context.explicit)) {
      return null;
    }

    const controller = new AbortController();
    context.addEventListener("abort", () => controller.abort(), {
      onDocChange: true,
    });

    const docText = context.state.doc.toString();
    let response: CompletionResponse;
    try {
      response = await provider.complete(
        context.pos,
        docText,
        controller.signal,
      );
    } catch (err) {
      if (context.aborted || (isRuntimeError(err) && err.kind === "aborted")) {
        return null;
      }
      return null;
    }

    if (context.aborted || response.items.length === 0) {
      return null;
    }

    const docLen = context.state.doc.length;
    const from = Math.max(0, Math.min(response.from, docLen));
    const to = Math.max(from, Math.min(response.to, docLen));
    const options = response.items.map(toCodeMirrorCompletion);

    const charBeforeFrom = from > 0 ? docText[from - 1] : "";
    const isQuotedPath =
      (charBeforeFrom === "'" ||
        charBeforeFrom === '"' ||
        charBeforeFrom === "/") &&
      response.items.some((i) => i.kind === "file" || i.kind === "folder");

    return {
      from,
      to,
      options,
      validFor: isQuotedPath
        ? COMPLETION_PATH_VALID_FOR
        : COMPLETION_IDENT_VALID_FOR,
    };
  };
}

function createDsAutocompleteExtension(providerRef: IdeProviderRef): Extension {
  return [
    autocompletion({
      override: [createDsCompletionSource(providerRef)],
      activateOnTyping: true,
      activateOnTypingDelay: 80,
      interactionDelay: 0,
      activateOnCompletion: (completion) =>
        Boolean((completion as DsCompletion).retrigger),
      closeOnBlur: true,
      icons: false,
      maxRenderedOptions: 60,
      defaultKeymap: true,
      addToOptions: [
        {
          position: 20,
          render(completion) {
            const ds = completion as DsCompletion;
            const kind = ds.dsKind ?? "keyword";
            const badge = document.createElement("span");
            badge.className = `cm-ds-completion-kind cm-ds-kind-${kind}`;
            badge.textContent = KIND_BADGE_LABELS[kind] ?? kind;
            badge.setAttribute("aria-hidden", "true");
            return badge;
          },
        },
      ],
    }),
    keymap.of([
      {
        key: "Tab",
        run(view) {
          return completionStatus(view.state) === "active"
            ? acceptCompletion(view)
            : false;
        },
      },
    ]),
  ];
}

// ---------------------------------------------------------------------------
// 2. Hover tooltip extension
// ---------------------------------------------------------------------------

function createDsHoverExtension(providerRef: IdeProviderRef): Extension {
  const activeControllers = new WeakMap<EditorView, AbortController>();

  const abortViewHover = (view: EditorView) => {
    const prev = activeControllers.get(view);
    if (prev) {
      prev.abort();
      activeControllers.delete(view);
    }
  };

  const cleanupPlugin = ViewPlugin.fromClass(
    class {
      private readonly view: EditorView;
      constructor(view: EditorView) {
        this.view = view;
      }
      destroy() {
        abortViewHover(this.view);
      }
    },
  );

  return [
    cleanupPlugin,
    hoverTooltip(
      async (view, pos): Promise<Tooltip | null> => {
        const provider = providerRef.current;
        if (!provider) {
          return null;
        }
        abortViewHover(view);
        const controller = new AbortController();
        activeControllers.set(view, controller);

        const docAtRequest = view.state.doc;
        const docText = docAtRequest.toString();

        let response: HoverResponse | null;
        try {
          response = await provider.hover(pos, docText, controller.signal);
        } catch {
          return null;
        } finally {
          if (activeControllers.get(view) === controller) {
            activeControllers.delete(view);
          }
        }

        if (
          controller.signal.aborted ||
          !response ||
          response.contents.trim().length === 0 ||
          view.state.doc !== docAtRequest
        ) {
          return null;
        }

        const docLen = view.state.doc.length;
        const from = response.span
          ? Math.max(0, Math.min(response.span.start, docLen))
          : pos;
        const end = response.span
          ? Math.max(from, Math.min(response.span.end, docLen))
          : undefined;

        return {
          pos: from,
          ...(end !== undefined ? { end } : {}),
          above: true,
          create() {
            const dom = document.createElement("div");
            dom.className = "cm-ds-markdown cm-ds-hover-tooltip";
            dom.setAttribute("data-testid", "cm-hover-tooltip");
            dom.innerHTML = renderSanitizedMarkdown(response.contents);
            return { dom };
          },
        };
      },
      {
        hoverTime: 300,
        hideOnChange: true,
      },
    ),
  ];
}

// ---------------------------------------------------------------------------
// 3. Signature help tooltip extension
// ---------------------------------------------------------------------------

interface SignatureHelpState {
  readonly response: SignatureHelpResponse | null;
  readonly pos: number;
  readonly selectedSignature: number | null;
  readonly dismissed: boolean;
}

const EMPTY_SIG_STATE: SignatureHelpState = {
  response: null,
  pos: 0,
  selectedSignature: null,
  dismissed: false,
};

const setSignatureHelpEffect = StateEffect.define<{
  response: SignatureHelpResponse | null;
  pos: number;
}>();
const triggerSignatureHelpEffect = StateEffect.define<void>();
const dismissSignatureHelpEffect = StateEffect.define<void>();
const stepSignatureOverloadEffect = StateEffect.define<1 | -1>();

function createChevronSvg(direction: "prev" | "next"): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("width", "12");
  svg.setAttribute("height", "12");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.75");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(ns, "path");
  path.setAttribute(
    "d",
    direction === "prev" ? "M15 18l-6-6 6-6" : "M9 18l6-6-6-6",
  );
  svg.appendChild(path);
  return svg;
}

function buildSignatureHelpTooltip(
  state: SignatureHelpState,
): Tooltip | null {
  if (state.dismissed || !state.response || state.response.signatures.length === 0) {
    return null;
  }
  const resp = state.response;
  const sigCount = resp.signatures.length;
  const activeIdx = Math.max(
    0,
    Math.min(
      state.selectedSignature ?? resp.activeSignature ?? 0,
      sigCount - 1,
    ),
  );
  const sig = resp.signatures[activeIdx]!;
  const activeParamIdx =
    sig.activeParameter ??
    (activeIdx === resp.activeSignature ? resp.activeParameter : undefined);

  return {
    pos: state.pos,
    above: true,
    strictSide: false,
    create(view) {
      const dom = document.createElement("div");
      dom.className = "cm-ds-signature-help";
      dom.setAttribute("data-testid", "cm-signature-help");
      dom.setAttribute("role", "status");
      dom.setAttribute("aria-live", "polite");

      const header = document.createElement("div");
      header.className = "cm-ds-sig-header";

      const code = document.createElement("div");
      code.className = "cm-ds-sig-label";

      const activeParam =
        activeParamIdx !== undefined ? sig.parameters[activeParamIdx] : undefined;
      if (
        activeParam &&
        activeParam.start >= 0 &&
        activeParam.end <= sig.label.length &&
        activeParam.start <= activeParam.end
      ) {
        code.appendChild(
          document.createTextNode(sig.label.slice(0, activeParam.start)),
        );
        const paramSpan = document.createElement("span");
        paramSpan.className = "cm-ds-sig-active-param";
        paramSpan.setAttribute("data-testid", "cm-signature-active-param");
        paramSpan.textContent = sig.label.slice(
          activeParam.start,
          activeParam.end,
        );
        code.appendChild(paramSpan);
        code.appendChild(
          document.createTextNode(sig.label.slice(activeParam.end)),
        );
      } else {
        code.textContent = sig.label;
      }

      header.appendChild(code);

      if (sigCount > 1) {
        const pager = document.createElement("div");
        pager.className = "cm-ds-sig-pager";

        const prevBtn = document.createElement("button");
        prevBtn.type = "button";
        prevBtn.className = "cm-ds-sig-pager-btn";
        prevBtn.setAttribute("aria-label", "Previous signature");
        prevBtn.appendChild(createChevronSvg("prev"));
        prevBtn.addEventListener("mousedown", (e) => {
          e.preventDefault();
        });
        prevBtn.addEventListener("click", () => {
          view.dispatch({ effects: stepSignatureOverloadEffect.of(-1) });
        });

        const count = document.createElement("span");
        count.className = "cm-ds-sig-pager-count";
        count.textContent = `${activeIdx + 1}/${sigCount}`;

        const nextBtn = document.createElement("button");
        nextBtn.type = "button";
        nextBtn.className = "cm-ds-sig-pager-btn";
        nextBtn.setAttribute("aria-label", "Next signature");
        nextBtn.appendChild(createChevronSvg("next"));
        nextBtn.addEventListener("mousedown", (e) => {
          e.preventDefault();
        });
        nextBtn.addEventListener("click", () => {
          view.dispatch({ effects: stepSignatureOverloadEffect.of(1) });
        });

        pager.appendChild(prevBtn);
        pager.appendChild(count);
        pager.appendChild(nextBtn);
        header.appendChild(pager);
      }

      dom.appendChild(header);

      if (sig.documentation && sig.documentation.trim().length > 0) {
        const docEl = document.createElement("div");
        docEl.className = "cm-ds-markdown cm-ds-sig-doc";
        docEl.innerHTML = renderSanitizedMarkdown(sig.documentation);
        dom.appendChild(docEl);
      }

      return { dom };
    },
  };
}

/**
 * Returns `true` when `changes` actually inserted `(` or `,` immediately before `pos`
 * (so Backspace/Delete landing back onto an existing `(` or `,` does not count as a trigger).
 */
function insertedCallTriggerChar(
  changes: ChangeDesc,
  pos: number,
  docText: string,
): boolean {
  if (pos <= 0) {
    return false;
  }
  const ch = docText[pos - 1];
  if (ch !== "(" && ch !== ",") {
    return false;
  }
  let inserted = false;
  changes.iterChangedRanges((_fromA, _toA, fromB, toB) => {
    if (pos > fromB && pos <= toB) {
      inserted = true;
    }
  });
  return inserted;
}

const signatureHelpField = StateField.define<SignatureHelpState>({
  create: () => EMPTY_SIG_STATE,
  update(value, tr) {
    let next = value;
    if (tr.docChanged && next.response !== null) {
      next = {
        ...next,
        pos: tr.changes.mapPos(next.pos),
      };
    }
    if (next.dismissed && (tr.docChanged || tr.selection)) {
      const pos = tr.state.selection.main.head;
      const docText = tr.state.doc.toString();
      if (
        !isInsideOpenCall(docText, pos) ||
        (tr.docChanged && insertedCallTriggerChar(tr.changes, pos, docText))
      ) {
        // Re-enable automatic signature help once the user leaves the call or inserts `(` / `,`.
        next = { ...next, dismissed: false };
      }
    }
    for (const effect of tr.effects) {
      if (effect.is(setSignatureHelpEffect)) {
        const sameLabel =
          effect.value.response !== null &&
          next.response !== null &&
          effect.value.response.signatures.length ===
            next.response.signatures.length &&
          effect.value.response.signatures[0]?.label ===
            next.response.signatures[0]?.label;
        next = {
          response: effect.value.response,
          pos: effect.value.pos,
          selectedSignature: sameLabel ? next.selectedSignature : null,
          dismissed: false,
        };
      } else if (effect.is(dismissSignatureHelpEffect)) {
        next = { ...next, response: null, selectedSignature: null, dismissed: true };
      } else if (effect.is(triggerSignatureHelpEffect)) {
        next = { ...next, dismissed: false };
      } else if (effect.is(stepSignatureOverloadEffect)) {
        if (next.response && next.response.signatures.length > 1) {
          const total = next.response.signatures.length;
          const cur = next.selectedSignature ?? next.response.activeSignature ?? 0;
          const stepped = (cur + effect.value + total) % total;
          next = { ...next, selectedSignature: stepped };
        }
      }
    }
    return next;
  },
  provide: (field) => showTooltip.from(field, buildSignatureHelpTooltip),
});

function createDsSignatureHelpExtension(
  providerRef: IdeProviderRef,
): Extension {
  const plugin = ViewPlugin.fromClass(
    class {
      private readonly view: EditorView;
      private timer: ReturnType<typeof setTimeout> | undefined;
      private abortController: AbortController | null = null;
      private requestSeq = 0;
      private destroyed = false;

      constructor(view: EditorView) {
        this.view = view;
      }

      update(update: ViewUpdate) {
        const dismissed = update.transactions.some((tr) =>
          tr.effects.some((e) => e.is(dismissSignatureHelpEffect)),
        );
        if (dismissed) {
          this.requestSeq += 1;
          this.cancelPending();
          return;
        }

        const explicitlyTriggered = update.transactions.some((tr) =>
          tr.effects.some((e) => e.is(triggerSignatureHelpEffect)),
        );
        if (explicitlyTriggered) {
          this.schedule(0, true);
          return;
        }

        if (update.focusChanged && !update.view.hasFocus) {
          const seq = ++this.requestSeq;
          this.cancelPending();
          if (update.state.field(signatureHelpField, false)?.response != null) {
            queueMicrotask(() => {
              if (
                !this.destroyed &&
                seq === this.requestSeq &&
                !this.view.hasFocus &&
                this.view.state.field(signatureHelpField, false) !== undefined
              ) {
                this.view.dispatch({
                  effects: setSignatureHelpEffect.of({ response: null, pos: 0 }),
                });
              }
            });
          }
          return;
        }

        if (!update.docChanged && !update.selectionSet && !update.focusChanged) {
          return;
        }
        if (
          !update.view.hasFocus ||
          update.state.field(signatureHelpField, false) === undefined
        ) {
          return;
        }

        const pos = update.state.selection.main.head;
        const docText = update.state.doc.toString();

        if (!isInsideOpenCall(docText, pos)) {
          const seq = ++this.requestSeq;
          this.cancelPending();
          if (update.state.field(signatureHelpField, false)?.response != null) {
            queueMicrotask(() => {
              if (
                !this.destroyed &&
                seq === this.requestSeq &&
                this.view.state.field(signatureHelpField, false) !== undefined &&
                !isInsideOpenCall(
                  this.view.state.doc.toString(),
                  this.view.state.selection.main.head,
                )
              ) {
                this.view.dispatch({
                  effects: setSignatureHelpEffect.of({ response: null, pos }),
                });
              }
            });
          }
          return;
        }

        if (update.state.field(signatureHelpField, false)?.dismissed) {
          return;
        }

        const immediate =
          update.docChanged &&
          insertedCallTriggerChar(update.changes, pos, docText);
        this.schedule(immediate ? 0 : 80, false);
      }

      private schedule(delayMs: number, explicit: boolean) {
        this.cancelPending();
        const run = () => {
          this.timer = undefined;
          void this.fetch(explicit);
        };
        if (delayMs === 0) {
          run();
        } else {
          this.timer = setTimeout(run, delayMs);
        }
      }

      private async fetch(explicit: boolean) {
        if (this.destroyed) {
          return;
        }
        const provider = providerRef.current;
        if (!provider || (!explicit && !this.view.hasFocus)) {
          return;
        }
        const docSnapshot = this.view.state.doc;
        const pos = this.view.state.selection.main.head;
        const docText = docSnapshot.toString();
        if (!explicit && !isInsideOpenCall(docText, pos)) {
          return;
        }

        const seq = ++this.requestSeq;
        const controller = new AbortController();
        this.abortController = controller;

        let response: SignatureHelpResponse | null;
        try {
          response = await provider.signatureHelp(
            pos,
            docText,
            controller.signal,
          );
        } catch {
          return;
        } finally {
          if (this.abortController === controller) {
            this.abortController = null;
          }
        }

        const currentField = this.view.state.field(signatureHelpField, false);
        if (
          this.destroyed ||
          seq !== this.requestSeq ||
          controller.signal.aborted ||
          currentField === undefined ||
          currentField.dismissed ||
          this.view.state.doc !== docSnapshot ||
          this.view.state.selection.main.head !== pos ||
          (!explicit && !this.view.hasFocus)
        ) {
          return;
        }

        this.view.dispatch({
          effects: setSignatureHelpEffect.of({ response, pos }),
        });
      }

      private cancelPending() {
        if (this.timer !== undefined) {
          clearTimeout(this.timer);
          this.timer = undefined;
        }
        if (this.abortController) {
          this.abortController.abort();
          this.abortController = null;
        }
      }

      destroy() {
        this.destroyed = true;
        this.requestSeq += 1;
        this.cancelPending();
      }
    },
  );

  return [
    signatureHelpField,
    plugin,
    keymap.of([
      {
        key: "Mod-Shift-Space",
        run(view) {
          view.dispatch({ effects: triggerSignatureHelpEffect.of() });
          return true;
        },
      },
      {
        key: "Ctrl-Shift-Space",
        run(view) {
          view.dispatch({ effects: triggerSignatureHelpEffect.of() });
          return true;
        },
      },
      {
        key: "Escape",
        run(view) {
          const sig = view.state.field(signatureHelpField, false);
          if (sig && !sig.dismissed && sig.response !== null) {
            view.dispatch({ effects: dismissSignatureHelpEffect.of() });
            return true;
          }
          return false;
        },
      },
    ]),
  ];
}

// ---------------------------------------------------------------------------
// 4. Shared M4-22 token-based theme for completion, hover & signature help
// ---------------------------------------------------------------------------

/**
 * CodeMirror 6 overlay styles strictly using M4-22 design tokens (`docs/design/DESIGN.md` §2–§6).
 * Enforces WCAG AA contrast in both dark and light themes, including stepping tertiary text up
 * to `--text-secondary` inside selected rows (`DESIGN.md §2.3`).
 */
export const dsIdeTheme = EditorView.theme({
  // Active snippet tabstop highlight & empty tabstop marker (overrides CodeMirror raw hexes)
  ".cm-snippetField": {
    backgroundColor: "var(--accent-fill)",
    borderRadius: "2px",
  },
  ".cm-snippetFieldPosition": {
    borderLeftColor: "var(--accent)",
  },
  // Autocomplete list popup
  ".cm-tooltip.cm-tooltip-autocomplete": {
    backgroundColor: "var(--surface-overlay)",
    border: "1px solid var(--border-default)",
    borderRadius: "var(--r-lg)",
    boxShadow: "var(--shadow-overlay)",
    padding: "4px",
    minWidth: "240px",
    maxWidth: "460px",
    overflow: "visible",
  },
  ".cm-tooltip.cm-tooltip-autocomplete > ul": {
    fontFamily: "var(--ds-font-mono)",
    fontSize: "12px",
    lineHeight: "18px",
    fontFeatureSettings: '"calt" 0',
    maxHeight: "252px",
    overflowY: "auto",
    margin: "0",
    padding: "0",
  },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li": {
    display: "flex",
    alignItems: "center",
    gap: "8px",
    height: "28px",
    padding: "0 8px",
    borderRadius: "var(--r-sm)",
    color: "var(--text-secondary)",
    cursor: "pointer",
  },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li:hover": {
    backgroundColor: "var(--fill-hover)",
    color: "var(--text-primary)",
  },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected]": {
    backgroundColor: "var(--fill-selected) !important",
    color: "var(--text-primary) !important",
  },
  ".cm-ds-completion-kind": {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    minWidth: "32px",
    height: "18px",
    padding: "0 4px",
    borderRadius: "var(--r-sm)",
    backgroundColor: "var(--surface-sunken)",
    border: "1px solid var(--border-subtle)",
    color: "var(--text-tertiary)",
    fontFamily: "var(--ds-font-mono)",
    fontSize: "10px",
    lineHeight: "16px",
    fontWeight: "500",
    textTransform: "uppercase",
    letterSpacing: "0.04em",
    flexShrink: "0",
  },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li:hover .cm-ds-completion-kind, .cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected] .cm-ds-completion-kind":
    {
      color: "var(--text-secondary)",
      borderColor: "var(--border-default)",
    },
  ".cm-completionLabel": {
    color: "var(--text-secondary)",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    flex: "0 1 auto",
  },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li:hover .cm-completionLabel, .cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected] .cm-completionLabel":
    {
      color: "var(--text-primary)",
    },
  ".cm-completionMatchedText": {
    color: "var(--text-primary)",
    fontWeight: "600",
    textDecoration: "none",
  },
  ".cm-completionDetail": {
    marginLeft: "auto",
    paddingLeft: "12px",
    color: "var(--text-tertiary)",
    fontStyle: "normal",
    fontSize: "11px",
    lineHeight: "16px",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    maxWidth: "220px",
    flexShrink: "1",
  },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li:hover .cm-completionDetail, .cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected] .cm-completionDetail":
    {
      color: "var(--text-secondary)",
    },
  // Completion documentation side panel
  ".cm-tooltip.cm-completionInfo": {
    backgroundColor: "var(--surface-overlay)",
    border: "1px solid var(--border-default)",
    borderRadius: "var(--r-lg)",
    boxShadow: "var(--shadow-overlay)",
    padding: "8px 12px",
    maxWidth: "360px",
    maxHeight: "240px",
    overflowY: "auto",
    whiteSpace: "normal",
    color: "var(--text-secondary)",
    fontFamily: "var(--ds-font-sans)",
    fontSize: "12px",
    lineHeight: "18px",
  },
  ".cm-ds-completion-info-detail": {
    fontFamily: "var(--ds-font-mono)",
    fontSize: "11px",
    lineHeight: "16px",
    fontFeatureSettings: '"calt" 0',
    color: "var(--text-primary)",
    whiteSpace: "pre-wrap",
    wordBreak: "break-word",
  },
  ".cm-ds-completion-info-detail + .cm-ds-completion-info-doc": {
    marginTop: "8px",
    paddingTop: "8px",
    borderTop: "1px solid var(--border-subtle)",
  },
  ".cm-tooltip.cm-completionInfo.cm-completionInfo-right": {
    marginLeft: "4px",
  },
  ".cm-tooltip.cm-completionInfo.cm-completionInfo-left": {
    marginRight: "4px",
  },
  // Hover tooltip
  ".cm-ds-hover-tooltip": {
    padding: "8px 12px",
    maxWidth: "420px",
    maxHeight: "280px",
    overflowY: "auto",
    color: "var(--text-secondary)",
    fontFamily: "var(--ds-font-sans)",
    fontSize: "12px",
    lineHeight: "18px",
  },
  // Shared sanitized Markdown styling inside hover, completion info, and signature help
  ".cm-ds-markdown p": {
    margin: "0 0 8px 0",
  },
  ".cm-ds-markdown p:last-child": {
    marginBottom: "0",
  },
  ".cm-ds-markdown pre": {
    margin: "0 0 8px 0",
    padding: "8px",
    borderRadius: "var(--r-sm)",
    backgroundColor: "var(--surface-sunken)",
    border: "1px solid var(--border-subtle)",
    color: "var(--text-primary)",
    fontFamily: "var(--ds-font-mono)",
    fontSize: "12px",
    lineHeight: "18px",
    fontFeatureSettings: '"calt" 0',
    overflowX: "auto",
  },
  ".cm-ds-markdown pre:last-child": {
    marginBottom: "0",
  },
  ".cm-ds-markdown pre code": {
    padding: "0",
    backgroundColor: "transparent",
    border: "none",
    fontSize: "inherit",
    color: "inherit",
  },
  ".cm-ds-markdown code": {
    fontFamily: "var(--ds-font-mono)",
    fontSize: "11px",
    fontFeatureSettings: '"calt" 0',
    color: "var(--text-primary)",
    backgroundColor: "var(--surface-sunken)",
    padding: "1px 4px",
    borderRadius: "var(--r-sm)",
  },
  ".cm-ds-markdown ul": {
    margin: "4px 0 0 0",
    paddingLeft: "16px",
    listStyleType: "disc",
  },
  ".cm-ds-markdown li": {
    margin: "2px 0",
    fontFamily: "var(--ds-font-mono)",
    fontSize: "11px",
    lineHeight: "16px",
    color: "var(--text-secondary)",
  },
  // Signature help tooltip
  ".cm-ds-signature-help": {
    padding: "8px 12px",
    maxWidth: "460px",
    backgroundColor: "var(--surface-overlay)",
    color: "var(--text-secondary)",
  },
  ".cm-ds-sig-header": {
    display: "flex",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: "12px",
  },
  ".cm-ds-sig-label": {
    fontFamily: "var(--ds-font-mono)",
    fontSize: "12px",
    lineHeight: "18px",
    fontFeatureSettings: '"calt" 0',
    color: "var(--text-secondary)",
    whiteSpace: "pre-wrap",
    wordBreak: "break-word",
    minWidth: "0",
  },
  ".cm-ds-sig-active-param": {
    color: "var(--text-primary)",
    fontWeight: "600",
    borderBottom: "1.5px solid var(--accent)",
    paddingBottom: "1px",
  },
  ".cm-ds-sig-pager": {
    display: "inline-flex",
    alignItems: "center",
    gap: "4px",
    flexShrink: "0",
  },
  ".cm-ds-sig-pager-count": {
    fontFamily: "var(--ds-font-mono)",
    fontSize: "11px",
    lineHeight: "16px",
    fontVariantNumeric: "tabular-nums",
    color: "var(--text-tertiary)",
  },
  ".cm-ds-sig-pager-btn": {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    width: "24px",
    height: "24px",
    padding: "0",
    border: "1px solid transparent",
    borderRadius: "var(--r-sm)",
    backgroundColor: "transparent",
    color: "var(--text-tertiary)",
    cursor: "pointer",
  },
  ".cm-ds-sig-pager-btn:hover": {
    backgroundColor: "var(--fill-hover)",
    borderColor: "var(--border-default)",
    color: "var(--text-primary)",
  },
  ".cm-ds-sig-pager-btn:active": {
    backgroundColor: "var(--fill-pressed)",
  },
  ".cm-ds-sig-pager-btn:focus-visible": {
    outline: "2px solid var(--accent)",
    outlineOffset: "1px",
  },
  ".cm-ds-sig-doc": {
    marginTop: "8px",
    paddingTop: "8px",
    borderTop: "1px solid var(--border-subtle)",
    fontFamily: "var(--ds-font-sans)",
    fontSize: "12px",
    lineHeight: "18px",
    color: "var(--text-secondary)",
  },
});

/**
 * Closes any active completion or signature-help popups on `view` without tearing down the
 * underlying CodeMirror state fields (safe during DataScript ↔ Markdown cell-kind switches).
 */
export function clearDsIdePopups(view: EditorView): void {
  closeCompletion(view);
  const sig = view.state.field(signatureHelpField, false);
  if (sig && (sig.response !== null || sig.dismissed)) {
    view.dispatch({
      effects: setSignatureHelpEffect.of({ response: null, pos: 0 }),
    });
  }
}

/**
 * Builds the combined CodeMirror 6 IDE extensions (autocomplete, hover tooltips, signature help,
 * and M4-22 overlay styling) backed by `providerRef`.
 *
 * When `enabled` is `false` (e.g. Markdown or plain-text cells), keeps the underlying
 * `@codemirror/autocomplete` and signature-help `StateField`s registered in an inert mode
 * (`activateOnTyping: false`, `defaultKeymap: false`) so switching a cell's kind never removes
 * fields out from under active tooltips and never intercepts typing or `Escape` in Markdown cells.
 */
export function createDsIdeExtensions(
  providerRef: IdeProviderRef,
  enabled = true,
): Extension {
  if (!enabled) {
    return [
      autocompletion({
        override: [],
        activateOnTyping: false,
        defaultKeymap: false,
      }),
      signatureHelpField,
      dsIdeTheme,
    ];
  }
  return [
    createDsAutocompleteExtension(providerRef),
    createDsHoverExtension(providerRef),
    createDsSignatureHelpExtension(providerRef),
    dsIdeTheme,
  ];
}
