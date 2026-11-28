# M4-23 — Web UI: design direction & approved mock (M4 v1)

**Status:** todo
**Depends on:** —
**Crates:** none (`docs/` only)
**Diagnostic codes:** none

## Goal
Decide the visual language of the web UI, with exact values, and get a human to approve it before
any components are built ([WEB_UI.md §1](../WEB_UI.md#1-product-vision--aesthetic-direction),
D-063). WEB_UI.md §1 gives the principles (dark-first, hairline borders, monochrome icons,
typography-led hierarchy); this task turns them into numbers and a mock. M4-22 then builds them
into `web/`. This task writes no code in `web/`, so it can run at any time. Split out of M4-02.

**This task needs the user.** It is done only when the user has approved the mock and
`docs/DESIGN.md`. Don't pick it up in an unattended run: if nobody is there to review, stop after
step 2 and leave the status `in-progress` with a note saying the mock is waiting for review.

## Scope
1. **`docs/DESIGN.md`**: exact values, not adjectives:
   - colors as hex values for every surface, border, text and accent level, in both dark and
     light themes, named after the semantic CSS custom properties in WEB_UI.md §6 (`--surface-*`,
     `--border-*`, `--text-*`, `--accent-*`), plus colors for diagnostics (error, warning, info)
     and execution state (running, stale, done, failed);
   - fonts (one sans for UI and prose, one mono for code, grids and numbers) that can be
     self-hosted under `web/` (the server's CSP blocks external fonts), with their licenses checked;
   - a type scale (sizes, weights and line heights for every text role), a 4px spacing grid,
     row heights (tree rows, grid rows, toolbar), corner radii, border widths (1px hairlines),
     the focus ring, and animation durations and easing;
   - one icon set with a fixed size and stroke (for example Lucide at 16px and 1.5px stroke), and
     one headless component library for menus, dialogs and tooltips (for example Radix), so later
     tasks don't each pick their own;
   - for each inspiration in WEB_UI.md §1 (DuckDB UI, Obsidian, VS Code, ADX, Claude Code), one
     line on what we take from it. If `docs/design/refs/` has reference screenshots, use them.
2. **Static mock**: a single self-contained HTML file (`docs/design/mock.html`, no build step, no
   external requests) using only the values in `docs/DESIGN.md`. It shows the three-pane workspace
   from WEB_UI.md §4 with realistic content: a nested file tree with long names, a notebook with a
   Markdown cell, a DataScript cell, a diagnostic card, a timing line and a placeholder result
   grid; the Scratchpad empty state; and the "changed on disk" banner. A theme switch shows both
   themes. Commit screenshots of it in both themes at 1280px and 1440px under
   `docs/design/screenshots/M4-23/`.
3. **Review and approval**: ask the user to review the mock, the screenshots and
   `docs/DESIGN.md`, and iterate until they approve. Then record the chosen fonts, icon set and
   component library as a new decision in DECISIONS.md.

## Acceptance criteria
- [ ] `docs/DESIGN.md`, `docs/design/mock.html` and the screenshots are committed.
- [ ] The user has approved them. Say so, with the date, in this file when marking the task done.
- [ ] DECISIONS.md records the fonts, icon set and component library.

## Follow-ups
