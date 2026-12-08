import { describe, expect, it } from "vitest";
import {
  fuzzyMatch,
  fuzzyMatchFilePath,
  highlightMatchSegments,
} from "../fuzzyMatch.ts";

describe("fuzzyMatch", () => {
  it("matches empty query with zero score and no highlight indices", () => {
    expect(fuzzyMatch("", "orders.parquet")).toEqual({ score: 0, matches: [] });
    expect(fuzzyMatch("   ", "orders.parquet")).toEqual({
      score: 0,
      matches: [],
    });
  });

  it("ranks exact prefix higher than mid-word substring and subsequence matches", () => {
    const prefix = fuzzyMatch("ord", "orders.parquet");
    const mid = fuzzyMatch("ord", "records-audit.dsnb");
    const subseq = fuzzyMatch("ord", "vendor_dim.csv");

    expect(prefix).not.toBeNull();
    expect(mid).not.toBeNull();
    expect(subseq).not.toBeNull();
    expect(prefix!.score).toBeGreaterThan(mid!.score);
    expect(mid!.score).toBeGreaterThan(subseq!.score);
    expect(prefix!.matches).toEqual([0, 1, 2]);
    expect(mid!.matches).toEqual([3, 4, 5]);
    expect(subseq!.matches).toEqual([4, 5, 7]);
  });

  it("returns null when characters do not appear in order", () => {
    expect(fuzzyMatch("xyz", "orders.parquet")).toBeNull();
    expect(fuzzyMatch("dro", "orders.parquet")).toBeNull();
  });

  it("prefers filename matches over path-only matches in fuzzyMatchFilePath", () => {
    const nameMatch = fuzzyMatchFilePath("sales", "sales.dsnb", "notebooks/");
    const dirMatch = fuzzyMatchFilePath("sales", "summary.dsnb", "sales/");
    expect(nameMatch).not.toBeNull();
    expect(dirMatch).not.toBeNull();
    expect(nameMatch!.score).toBeGreaterThan(dirMatch!.score);
    expect(nameMatch!.nameMatches).toEqual([0, 1, 2, 3, 4]);
    expect(nameMatch!.dirMatches).toEqual([]);
    expect(dirMatch!.dirMatches).toEqual([0, 1, 2, 3, 4]);
    expect(dirMatch!.nameMatches).toEqual([]);
  });

  it("matches cross-segment folder + filename queries", () => {
    const hit = fuzzyMatchFilePath("data/ord", "orders.csv", "data/");
    expect(hit).not.toBeNull();
    expect(hit!.dirMatches).toEqual([0, 1, 2, 3, 4]);
    expect(hit!.nameMatches).toEqual([0, 1, 2]);
  });

  it("splits text into contiguous matched/unmatched highlight segments", () => {
    expect(highlightMatchSegments("vendor_dim.csv", [4, 5, 7])).toEqual([
      { text: "vend", matched: false },
      { text: "or", matched: true },
      { text: "_", matched: false },
      { text: "d", matched: true },
      { text: "im.csv", matched: false },
    ]);
  });
});
