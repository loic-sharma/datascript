import { EditorState } from "@codemirror/state";
import { syntaxTree } from "@codemirror/language";
import { describe, expect, it } from "vitest";
import { datascriptLanguage } from "../datascriptLanguage.ts";

function collectTokens(source: string): Array<{ text: string; type: string }> {
  const state = EditorState.create({
    doc: source,
    extensions: [datascriptLanguage],
  });
  const tree = syntaxTree(state);
  const tokens: Array<{ text: string; type: string }> = [];
  tree.iterate({
    enter(node) {
      if (node.name !== "datascript" && node.from < node.to) {
        tokens.push({
          text: source.slice(node.from, node.to),
          type: node.name,
        });
      }
    },
  });
  return tokens;
}

describe("datascriptLanguage (D-026 highlighting)", () => {
  it("highlights keywords, pipe operators across newlines/comments, hyphenated operators, strings, numbers, and functions", () => {
    const code = [
      "let orders = from 'data/orders.csv'",
      "| /* filter */ where amount > 100 and status != 'cancelled'",
      "| project-away temp_col",
      "| summarize total = sum(amount) by customer_id",
      "// trailing comment",
    ].join("\n");

    const tokens = collectTokens(code);
    const byText = (text: string) =>
      tokens.filter((t) => t.text === text).map((t) => t.type);

    expect(byText("let")).toContain("keyword");
    expect(byText("from")).toContain("keyword");
    expect(byText("where")).toContain("keyword");
    expect(byText("project-away")).toContain("keyword");
    expect(byText("summarize")).toContain("keyword");
    expect(byText("and")).toContain("keyword");
    expect(byText("by")).toContain("keyword");
    expect(byText("'data/orders.csv'")).toContain("string");
    expect(byText("100")).toContain("number");
    expect(byText("/* filter */")).toContain("comment");
    expect(byText("// trailing comment")).toContain("comment");
    expect(byText("orders")).toContain("variableName");
  });

  it("does not highlight contextual operator names or `regex` outside their syntactic position", () => {
    const code =
      "from t | extend summarize = where + 1, regex = 'a' | where name matches regex '^a'";
    const tokens = collectTokens(code);
    const summarizeTok = tokens.find((t) => t.text === "summarize");
    const whereVarTok = tokens.find(
      (t) => t.text === "where" && t.type === "variableName",
    );
    const regexTokens = tokens.filter((t) => t.text === "regex");
    expect(summarizeTok?.type).toBe("variableName");
    expect(whereVarTok?.type).toBe("variableName");
    expect(regexTokens.map((t) => t.type)).toEqual(["variableName", "keyword"]);
  });

  it("handles datetime/timespan literals, quoted names, backtick identifiers, and illegal C/SQL operators", () => {
    const code =
      "from t | where ['order date'] >= datetime(2026-01-01) && `bad` <> 7d";
    const tokens = collectTokens(code);
    expect(tokens.find((t) => t.text === "['order date']")?.type).toBe(
      "variableName",
    );
    expect(tokens.find((t) => t.text === "datetime(2026-01-01)")?.type).toBe(
      "typeName",
    );
    expect(tokens.find((t) => t.text === "`bad`")?.type).toBe("invalid");
    expect(tokens.find((t) => t.text === "&&")?.type).toBe("invalid");
    expect(tokens.find((t) => t.text === "<>")?.type).toBe("invalid");
    expect(tokens.find((t) => t.text === "7d")?.type).toBe("number");
  });
});
