import {
  HighlightStyle,
  StreamLanguage,
  syntaxHighlighting,
  type StreamParser,
} from "@codemirror/language";
import { tags } from "@lezer/highlight";

interface DataScriptStreamState {
  inBlockComment: boolean;
  /** True immediately after `|` across whitespace/comments so the next identifier highlights as a pipe operator (D-026). */
  afterPipe: boolean;
}

const RESERVED_NOT_OPERATOR = new Set([
  "let",
  "true",
  "false",
  "null",
  "and",
  "or",
  "not",
]);

const HYPHENATED_OPERATORS = [
  "make-series",
  "mv-expand",
  "project-away",
  "project-rename",
  "project-reorder",
];

const WORD_OPERATORS = new Set([
  "and",
  "or",
  "not",
  "between",
  "has_cs",
  "has",
  "contains_cs",
  "contains",
  "startswith_cs",
  "startswith",
  "endswith_cs",
  "endswith",
  "in",
  "by",
  "asc",
  "desc",
  "on",
  "with",
]);

const TYPE_NAMES = new Set([
  "bool",
  "int",
  "long",
  "real",
  "string",
  "datetime",
  "timespan",
  "decimal",
  "guid",
  "dynamic",
]);

const IDENT_CHAR_RE = /[A-Za-z0-9_]/;

function matchWord(stream: { match: (p: RegExp | string, consume?: boolean) => unknown }, word: string): boolean {
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return Boolean(stream.match(new RegExp(`^${escaped}(?![A-Za-z0-9_])`)));
}

/**
 * CodeMirror 6 stream parser for DataScript, matching the context-free lexer and pipe-operator
 * rule in `editors/vscode/syntaxes/datascript.tmLanguage.json` (D-026).
 */
const datascriptStreamParser: StreamParser<DataScriptStreamState> = {
  name: "datascript",
  tokenTable: {
    fn: tags.function(tags.variableName),
  },
  startState(): DataScriptStreamState {
    return {
      inBlockComment: false,
      afterPipe: false,
    };
  },
  copyState(state: DataScriptStreamState): DataScriptStreamState {
    return { ...state };
  },
  token(stream, state): string | null {
    // Continue multi-line block comment without disturbing `afterPipe`.
    if (state.inBlockComment) {
      while (!stream.eol()) {
        if (stream.match("*/")) {
          state.inBlockComment = false;
          break;
        }
        stream.next();
      }
      return "comment";
    }

    if (stream.eatSpace()) {
      return null;
    }

    // Comments do not clear `afterPipe` (D-026: `| /* c */ where ...`).
    if (stream.match("//")) {
      stream.skipToEnd();
      return "comment";
    }
    if (stream.match("/*")) {
      state.inBlockComment = true;
      while (!stream.eol()) {
        if (stream.match("*/")) {
          state.inBlockComment = false;
          break;
        }
        stream.next();
      }
      return "comment";
    }

    // Pipe operator starts operator-name position.
    if (stream.peek() === "|") {
      if (stream.match("||")) {
        state.afterPipe = false;
        return "invalid";
      }
      stream.next();
      state.afterPipe = true;
      return "operator";
    }

    // Hyphenated pipe operators immediately after `|` (D-026).
    if (state.afterPipe) {
      for (const op of HYPHENATED_OPERATORS) {
        if (matchWord(stream, op)) {
          state.afterPipe = false;
          return "keyword";
        }
      }
    }

    const wasAfterPipe = state.afterPipe;
    state.afterPipe = false;

    // Quoted identifiers: `['order id']` or `["order id"]`.
    if (
      stream.match(
        /^\[(?:'(?:[^'\\\r\n]|\\[^\r\n])*'|"(?:[^"\\\r\n]|\\[^\r\n])*")\]/,
      )
    ) {
      return "variableName";
    }

    // Verbatim strings: `@'...'`, `@"..."`.
    if (stream.match(/^@'(?:[^'\r\n])*'?/) || stream.match(/^@"(?:[^"\r\n])*"?/)) {
      return "string";
    }

    // Escaped strings: `'...'`, `"..."`.
    if (
      stream.match(/^'(?:[^'\\\r\n]|\\[^\r\n])*'?/) ||
      stream.match(/^"(?:[^"\\\r\n]|\\[^\r\n])*"?/)
    ) {
      return "string";
    }

    // `datetime(...)` and `timespan(...)` literal tokens (ARCHITECTURE.md § Syntax).
    if (
      stream.match(/^datetime\([^)\r\n]*\)?/) ||
      stream.match(/^timespan\([^)\r\n]*\)?/)
    ) {
      return "typeName";
    }

    // Numbers & timespan suffix literals (`7d`, `5m`, `100ms`, `1.5`, `42`).
    if (
      stream.match(
        /^(?:(?:\d[\d_]*(?:\.\d[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?\d[\d_]*)?)[A-Za-z_µ][A-Za-z0-9_µ]*/,
      )
    ) {
      return "number";
    }
    if (
      stream.match(
        /^(?:(?:\d[\d_]*\.\d[\d_]*|\.\d[\d_]*)(?:[eE][+-]?\d[\d_]*)?|\d[\d_]*[eE][+-]?\d[\d_]*|\d[\d_]*)/,
      )
    ) {
      return "number";
    }

    // Negated word operators: `!in~`, `!in`, `!contains`, `!has`, etc.
    if (
      stream.match(
        /^!(?:in~|(?:in|between|has_cs|has|contains_cs|contains|startswith_cs|startswith|endswith_cs|endswith)(?![A-Za-z0-9_]))/,
      )
    ) {
      return "keyword";
    }

    // Join side qualifiers: `$left`, `$right`.
    if (stream.match(/^\$(?:left|right)(?![A-Za-z0-9_])/)) {
      return "typeName";
    }

    // `in~` case-insensitive membership operator.
    if (stream.match(/^in~/)) {
      return "keyword";
    }

    // Illegal SQL/C operators (`&&`, `<>`).
    if (stream.match(/^(?:&&|<>)/)) {
      return "invalid";
    }

    // Multi-char and single-char operators.
    if (stream.match(/^(?:==|!=|<=|>=|=~|!~|\.\.)/)) {
      return "operator";
    }
    if (stream.match(/^[=<>+\-*/%~]/)) {
      return "operator";
    }
    if (stream.match(/^!/)) {
      return "invalid";
    }
    if (stream.match(/^[;,:()[\]{}.]/)) {
      return "punctuation";
    }

    // Identifiers and contextual keywords.
    if (stream.match(/^[A-Za-z_][A-Za-z0-9_]*/)) {
      const word = stream.current();

      if (wasAfterPipe && !RESERVED_NOT_OPERATOR.has(word)) {
        return "keyword";
      }

      if (word === "let") {
        return "keyword";
      }
      if (word === "true" || word === "false" || word === "null") {
        return "atom";
      }
      if (word === "from") {
        // Highlight `from` as keyword except when clearly used as a column name before `and`/`or`/`not`.
        const rest = stream.string.slice(stream.pos);
        if (
          /^\s*(?:$|['"[@$(]|\.?[0-9]|[A-Za-z_])/.test(rest) &&
          !/^\s*(?:not|and|or)(?![A-Za-z0-9_])/.test(rest)
        ) {
          return "keyword";
        }
      }
      if (word === "matches") {
        const rest = stream.string.slice(stream.pos);
        if (/^\s+regex(?![A-Za-z0-9_])/.test(rest)) {
          return "keyword";
        }
      }
      if (word === "regex") {
        const before = stream.string.slice(0, stream.start);
        if (/(?<![A-Za-z0-9_])matches\s+$/.test(before)) {
          return "keyword";
        }
      }
      if (word === "nulls") {
        const rest = stream.string.slice(stream.pos);
        if (/^\s+(?:first|last)(?![A-Za-z0-9_])/.test(rest)) {
          return "keyword";
        }
      }
      if (word === "first" || word === "last") {
        const before = stream.string.slice(0, stream.start);
        if (/(?<![A-Za-z0-9_])nulls\s+$/.test(before)) {
          return "keyword";
        }
      }
      if (word === "kind") {
        const rest = stream.string.slice(stream.pos);
        if (/^\s*=/.test(rest)) {
          return "keyword";
        }
      }
      if (WORD_OPERATORS.has(word)) {
        return "keyword";
      }

      // Function call or type conversion (`sum(...)`, `long(null)`).
      if (stream.peek() === "(") {
        return TYPE_NAMES.has(word) ? "typeName" : "fn";
      }

      if (TYPE_NAMES.has(word)) {
        return "typeName";
      }

      return "variableName";
    }

    // Backtick-quoted names are illegal in DataScript (datascript.tmLanguage.json).
    if (stream.match(/^`[^`\r\n]+`/)) {
      return "invalid";
    }

    // Consume any remaining single character so the stream always makes progress.
    const ch = stream.next();
    if (ch && IDENT_CHAR_RE.test(ch)) {
      return "variableName";
    }
    return null;
  },
  languageData: {
    commentTokens: {
      line: "//",
      block: { open: "/*", close: "*/" },
    },
  },
};

export const datascriptLanguage = StreamLanguage.define(datascriptStreamParser);

/**
 * Semantic-token CodeMirror highlight style shared by DataScript and Markdown editors
 * (`docs/design/DESIGN.md` §2.1). Uses only `--syn-*` and `--text-*` CSS variables so dark and
 * light themes switch instantaneously without reconfiguring the editor.
 */
export const dsHighlightStyle = HighlightStyle.define([
  { tag: tags.keyword, color: "var(--syn-keyword)" },
  { tag: tags.controlKeyword, color: "var(--syn-keyword)" },
  { tag: tags.operatorKeyword, color: "var(--syn-keyword)" },
  { tag: tags.definitionKeyword, color: "var(--syn-keyword)" },
  { tag: tags.function(tags.variableName), color: "var(--syn-function)" },
  { tag: tags.string, color: "var(--syn-string)" },
  { tag: tags.number, color: "var(--syn-number)" },
  { tag: tags.typeName, color: "var(--syn-type)" },
  { tag: tags.atom, color: "var(--syn-type)" },
  { tag: tags.bool, color: "var(--syn-type)" },
  { tag: tags.null, color: "var(--syn-type)" },
  { tag: tags.operator, color: "var(--syn-operator)" },
  { tag: tags.punctuation, color: "var(--syn-operator)" },
  { tag: tags.comment, color: "var(--syn-comment)", fontStyle: "italic" },
  {
    tag: tags.invalid,
    color: "var(--error)",
    textDecoration: "underline wavy var(--error)",
  },

  // Markdown syntax highlighting tokens (CodeMirror `@codemirror/lang-markdown`)
  {
    tag: tags.heading,
    color: "var(--text-primary)",
    fontWeight: "600",
  },
  { tag: tags.strong, fontWeight: "600", color: "var(--text-primary)" },
  { tag: tags.emphasis, fontStyle: "italic", color: "var(--text-primary)" },
  { tag: tags.strikethrough, textDecoration: "line-through" },
  {
    tag: tags.link,
    color: "var(--text-primary)",
    textDecoration: "underline",
  },
  { tag: tags.url, color: "var(--syn-string)" },
  { tag: tags.monospace, color: "var(--syn-function)" },
  { tag: tags.quote, color: "var(--text-secondary)", fontStyle: "italic" },
  { tag: tags.processingInstruction, color: "var(--text-tertiary)" },
  { tag: tags.meta, color: "var(--text-tertiary)" },
  { tag: tags.list, color: "var(--syn-keyword)" },
]);

export const dsSyntaxHighlighting = syntaxHighlighting(dsHighlightStyle);
