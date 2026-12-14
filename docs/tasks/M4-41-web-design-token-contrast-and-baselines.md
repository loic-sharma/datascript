# M4-41 — Web UI WCAG AA color-contrast polish & Linux visual baselines

**Status:** done — Raised dark `--text-tertiary`/`--syn-comment` (`#9c9993`) and `--error` (`#f89189`), light `--text-tertiary`/`--syn-comment` (`#68655f`), `--warning` (`#825600`), and `--error` (`#ad2c23`) in `tokens.css` (and synced `chartTheme.ts` and `DESIGN.md`), removed all M4-41 axe exclusions, added a WCAG AA token contrast unit test, fixed `update-web-snapshots.yml` to pass `--update-snapshots=all`, and regenerated all canonical Linux visual baselines.
**Depends on:** M4-39
**Crates:** `web/` (`web/src/styles/tokens.css`, `web/e2e/`)
**Diagnostic codes:** none.

## Goal
Bring the remaining borderline WCAG 2 AA color-contrast pairs caught by M4-39's expanded
`@axe-core/playwright` sweeps up to ≥ 4.5:1 across both dark and light themes, regenerate the
canonical Linux visual-regression baselines (`update-web-snapshots.yml`), and remove the narrow
element exclusions in the E2E axe tests.

## Carried over
- [x] (from M4-39) Raise dark-theme `NullBadge` (`--text-tertiary` on `bg-fill-hover`, currently
      4.37:1) to ≥ 4.5:1 and remove the dark-theme `[data-null="true"]` axe exclusion in
      `web/e2e/results-grid.spec.ts`.
- [x] (from M4-39) Raise light-theme `--text-tertiary` on tinted fills (`#6c6963` on `#e9e8e5`,
      currently 4.46:1) and light-theme `--warning` on selected inspector rows (`#8c5d00` on
      `#e0dfdc`, currently 4.28:1) to ≥ 4.5:1, and remove the light-theme axe exclusions in
      `web/e2e/inspector.spec.ts` and `web/e2e/design-system.spec.ts`.
- [x] (from M4-39) Raise danger-button active-state contrast (`--error` on `--fill-pressed` /
      active overlay, currently 4.12:1 dark / 4.06:1 light) to ≥ 4.5:1 and remove the
      `[data-preview="active"].text-error` axe exclusion in `web/e2e/design-system.spec.ts`.
- [x] (from M4-39) Regenerate canonical Linux visual-regression snapshots in
      `web/e2e/__snapshots__/` after updating tokens.

## Acceptance criteria
- [x] `npm run typecheck`, `npm run test:unit`, and `npm run test:e2e` pass in `web/` (including
      Linux visual baselines in CI) with zero M4-41 axe exclusions remaining.

## Follow-ups
