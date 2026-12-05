/**
 * Deterministic, case-insensitive fuzzy matcher for Quick Open (`Cmd/Ctrl+P`)
 * and Command Palette (`Cmd/Ctrl+K`).
 */

export interface FuzzyMatchResult {
  readonly score: number;
  /** Sorted character indices in the matched target string. */
  readonly matches: readonly number[];
}

export interface FilePathMatchResult {
  readonly score: number;
  /** Matched character indices within the file's basename (`name`). */
  readonly nameMatches: readonly number[];
  /** Matched character indices within the directory prefix (`dirPath`, e.g. `"data/"`). */
  readonly dirMatches: readonly number[];
}

export interface HighlightSegment {
  readonly text: string;
  readonly matched: boolean;
}

function isWordBoundary(target: string, index: number): boolean {
  if (index === 0) {
    return true;
  }
  const prev = target[index - 1]!;
  const cur = target[index]!;
  if (
    prev === "/" ||
    prev === "-" ||
    prev === "_" ||
    prev === "." ||
    prev === " " ||
    prev === ":"
  ) {
    return true;
  }
  // camelCase transition
  return prev >= "a" && prev <= "z" && cur >= "A" && cur <= "Z";
}

/**
 * Matches `query` as an ordered subsequence of `target` (case-insensitive) and computes a
 * deterministic relevance score favoring prefix matches, word boundaries, consecutive runs,
 * earlier offsets, and shorter targets.
 */
export function fuzzyMatch(
  rawQuery: string,
  target: string,
): FuzzyMatchResult | null {
  const query = rawQuery.trim().toLowerCase();
  if (query.length === 0) {
    return { score: 0, matches: [] };
  }
  if (target.length === 0 || query.length > target.length) {
    return null;
  }

  const targetLower = target.toLowerCase();

  // Fast substring check first: prefer contiguous exact substring hits when present.
  const exactIndex = targetLower.indexOf(query);
  if (exactIndex !== -1) {
    const matches: number[] = [];
    let score = 40;
    for (let i = 0; i < query.length; i++) {
      const pos = exactIndex + i;
      matches.push(pos);
      if (i > 0) {
        score += 12;
      }
      if (isWordBoundary(target, pos)) {
        score += 10;
      }
    }
    if (exactIndex === 0) {
      score += 35;
      if (query.length === target.length) {
        score += 25;
      }
    } else if (isWordBoundary(target, exactIndex)) {
      score += 15;
    }
    score -= exactIndex * 0.5;
    score -= (target.length - query.length) * 0.15;
    return { score, matches };
  }

  // Greedy left-to-right subsequence scan, rewarding word-boundary and consecutive matches.
  const matches: number[] = [];
  let qi = 0;
  let score = 0;
  let prevMatch = -2;

  for (let ti = 0; ti < targetLower.length && qi < query.length; ti++) {
    if (targetLower[ti] !== query[qi]) {
      continue;
    }
    matches.push(ti);
    let charScore = 4;
    if (ti === 0) {
      charScore += 18;
    } else if (isWordBoundary(target, ti)) {
      charScore += 12;
    }
    if (ti === prevMatch + 1) {
      charScore += 10;
    } else if (prevMatch >= 0) {
      charScore -= Math.min(8, (ti - prevMatch - 1) * 0.5);
    }
    score += charScore;
    prevMatch = ti;
    qi += 1;
  }

  if (qi < query.length) {
    return null;
  }

  score -= (target.length - query.length) * 0.15;
  return { score, matches };
}

/**
 * Matches a Quick Open query against a workspace file's `name` and directory prefix `dirPath`
 * (e.g. `dirPath = "data/"`, `name = "orders.parquet"`). Matches against `name` alone receive a
 * higher priority bonus than matches that span the full path.
 */
export function fuzzyMatchFilePath(
  rawQuery: string,
  name: string,
  dirPath: string,
): FilePathMatchResult | null {
  const query = rawQuery.trim();
  if (query.length === 0) {
    return { score: 0, nameMatches: [], dirMatches: [] };
  }

  const nameHit = fuzzyMatch(query, name);
  const fullPath = `${dirPath}${name}`;
  const fullHit = dirPath.length > 0 ? fuzzyMatch(query, fullPath) : null;

  if (nameHit && (!fullHit || nameHit.score + 20 >= fullHit.score)) {
    return {
      score: nameHit.score + 20,
      nameMatches: nameHit.matches,
      dirMatches: [],
    };
  }

  if (!fullHit) {
    return null;
  }

  const dirLen = dirPath.length;
  const dirMatches: number[] = [];
  const nameMatches: number[] = [];
  for (const idx of fullHit.matches) {
    if (idx < dirLen) {
      dirMatches.push(idx);
    } else {
      nameMatches.push(idx - dirLen);
    }
  }
  return {
    score: fullHit.score,
    nameMatches,
    dirMatches,
  };
}

/**
 * Splits `text` into contiguous matched / unmatched segments for rendering highlighted text.
 */
export function highlightMatchSegments(
  text: string,
  indices: readonly number[],
): HighlightSegment[] {
  if (text.length === 0) {
    return [];
  }
  if (indices.length === 0) {
    return [{ text, matched: false }];
  }
  const indexSet = new Set(indices);
  const segments: HighlightSegment[] = [];
  let start = 0;
  let currentMatched = indexSet.has(0);

  for (let i = 1; i < text.length; i++) {
    const matched = indexSet.has(i);
    if (matched !== currentMatched) {
      segments.push({ text: text.slice(start, i), matched: currentMatched });
      start = i;
      currentMatched = matched;
    }
  }
  segments.push({ text: text.slice(start), matched: currentMatched });
  return segments;
}
