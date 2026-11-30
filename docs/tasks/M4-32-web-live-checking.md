# M4-32 — Web UI: DataScript syntax highlighting & live notebook checking (M4 v1)

**Status:** done — CodeMirror 6 DataScript highlighting (`--syn-*` tokens, D-026), debounced whole-notebook & script live checking (`POST /api/check`) with stale-revision guards, inline squiggles, and keyboard-accessible diagnostic cards with Apply fix and cross-cell jump links (landed with M4-15 in PR #58).
**Depends on:** M4-15
**Crates:** `web/`
**Diagnostic codes:** none

## Goal
Make DataScript cells feel like an editor: syntax highlighting, and whole-notebook live checking
with inline squiggles and rustc/Claude-Code-style diagnostic cards that offer one-click fixes
([WEB_UI.md §4.2](../WEB_UI.md#42-center-pane--notebook-canvas), D-064). Split out of M4-15
(2026-11-29). The split also widened the original scope from notebook cells to `.ds` files and
Scratchpads, and added the stale-revision guards for check responses and **Apply fix**.

## Scope
- **Highlighting**: CodeMirror 6 DataScript syntax highlighting for DataScript cells, `.ds` files
  and Scratchpads. Token classes match `editors/vscode/syntaxes/datascript.tmLanguage.json` and
  D-026 (context-free lexing; hyphenated operator names such as `project-away` highlight as one
  keyword), and colors come only from the `--syn-*` tokens in `web/src/styles/tokens.css`.
- **Live checking**: debounced whole-notebook `POST /api/check` for `.dsnb` notebooks, `.ds` files
  and Scratchpads. Each tab tracks a document revision (generation): a response for an older
  revision is discarded, so diagnostics never point at text that has since changed.
- **Inline diagnostics**: squiggles and hover messages in CodeMirror, mapped from the grouped
  diagnostics onto the right cell.
- **Diagnostic cards**: rustc/Claude-Code-style cards below the cell, with one-click **Apply fix**
  for machine-applicable `Suggestion`s and jump links for secondary labels that point into another
  cell (e.g. `DS1003`'s first definition; `DS1085` comes from runs and lands in M4-09).
  **Apply fix** checks the revision the diagnostic was computed for and never applies stale UTF-16
  `TextEdit`s to modified text; a stale fix is disabled until the next check result arrives.

## Acceptance criteria
- [x] Vitest unit tests for mapping grouped diagnostics onto cells, for discarding stale check
      responses, and for refusing a stale **Apply fix**.
- [x] Vitest unit test that highlighting tokenizes keywords (including hyphenated operator names),
      strings, numbers, comments and operators as the TextMate grammar does.
- [x] Playwright test against a real `ds ui`: cross-cell live diagnostics (editing a `let` in cell 1
      updates cell 3), an Apply fix, and a `DS1003` jump link.
- [x] Keyboard accessibility of diagnostic cards (Apply fix and jump links reachable and usable from
      the keyboard).

## Carried over
- [x] (from M4-22) Build every screen this task adds from M4-22's tokens and components, meet [M4-22's design checklist](M4-22-web-design-system.md#design-checklist) in both themes, and attach screenshots of the new screens in both themes (1280px and 1440px) plus Playwright visual-regression baselines to the PR (a diagnostics screen matching `#screen=diagnostics` in `docs/design/mock/index.html`, and updated `shell-workspace-*`, `shell-conflict-*` and `shell-scratchpad-*` Linux baselines for highlighting and any squiggles). Copied when M4-15 was split.

## Follow-ups
- Handed to [M4-09](M4-09-web-results-grid.md): avoid re-dispatching stale raw offsets on tab remount when `/api/check` has failed by tracking the last pushed `diagnostics` array per editor instance.
- Handed to [M4-09](M4-09-web-results-grid.md): keep focus on the originating cell when a multi-cell **Apply fix** edits several cells.
- Informational: landed together with [M4-15](M4-15-web-cell-editing.md) in PR #58; all PR review items (debouncing after failed/slow initial checks, rendering `.ds` unattached diagnostics, ignoring Markdown prose edits in check signatures, hiding hover-tooltip Apply fix when stale via `@codemirror/lint` `tooltipFilter` without disturbing mapped squiggle ranges, gating stale jump links on freshness, anchoring card snippets/previews to checked text snapshots, omitting `cell N ·` when copying script diagnostics, and omitting cell-diff previews on unattached cards) were resolved inline.
