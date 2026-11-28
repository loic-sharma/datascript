# M4-22 — Web UI: design system (M4 v1)

**Status:** todo
**Depends on:** M4-21, M4-23
**Crates:** `web/`
**Diagnostic codes:** none

## Goal
Build the design approved in M4-23 (`docs/DESIGN.md`, `docs/design/mock.html`) into tokens and
components that every later UI task reuses
([WEB_UI.md §1](../WEB_UI.md#1-product-vision--aesthetic-direction), D-063), and define the design
checklist those tasks must meet. `docs/DESIGN.md` is the source of truth: if a value has to change
while building, update it there and say why in the PR. Split out of M4-02.

## Scope
- **Tokens & theming**:
  - CSS custom properties for both themes from `docs/DESIGN.md`, wired into the Tailwind config so
    components use semantic names (`bg-surface-1`, `text-muted`). Remove Tailwind's default color
    palette from the config so it can't be used by accident.
  - Fonts and icons are bundled and served from `'self'`.
  - **No flash of the wrong theme.** The CSP forbids inline scripts and the theme preference only
    arrives through the async `GET /api/info`, so: a small external script (`web/public/theme.js`,
    loaded synchronously in `<head>` before the stylesheet) sets `data-theme` on `<html>` from a
    `localStorage` copy of the last known theme, falling back to `prefers-color-scheme`. Once
    `getInfo` answers, the app applies the server's theme if it differs and refreshes the
    `localStorage` copy. Wrap `localStorage` access in try/catch.
- **Base components**: `Button`, `IconButton`, `Kbd` (keycap hints such as `⌘↵`), `Splitter`
  (drag-resizable, keyboard accessible), `TreeRow`, `Banner`, `Toast`, `EmptyState`, `Tooltip`,
  `Menu`, `Dialog`, `TextInput`, `Badge`, and file-kind icons (notebook, script, data, folder,
  other). Each shows every state it has: default, hover, focus-visible, active, disabled, plus
  loading and error where they apply.
- **Gallery**: a dev-only page (`/__gallery`, served by the Vite dev server and left out of the
  production build) that shows every component in every state, in both themes.
- **Visual tests**: Playwright visual-regression tests for the gallery run against the Vite dev
  server (not `ds ui`, which serves only the production build). Add an axe-core accessibility check
  (`@axe-core/playwright`) to the same tests. Later tasks reuse both for their own screens through
  M4-21's harness.

## Design checklist
M4-02 and every later UI task (M4-15, M4-09, M4-03, M4-04, M4-14, M4-05, M4-16, M4-17, M5-03) must
also meet this checklist; their task files point here.
- Only token colors: no default Tailwind palette (`blue-500`, `gray-*`) or hard-coded hex values in
  components.
- No axe-core violations in either theme, which covers WCAG AA color contrast.
- Icons all come from the chosen set, at the chosen size and stroke. No color emoji in UI chrome.
- Spacing and component sizes fall on the 4px grid (border widths, such as 1px hairlines, are
  exempt). Numbers in grids, counts and timings use tabular numerals.
- Every interactive element has hover, focus-visible, active and disabled states, and keyboard
  focus is always visible.
- Empty, loading and error states are designed, not left blank.
- Long names truncate with an ellipsis (in the middle for file paths) and show the full name in a
  tooltip.
- No content jumps: loading content reserves its space, and opening or closing a sidebar resizes
  the center pane smoothly without flicker or scroll-position loss.
- Quiet chrome: cell action bars, drag handles and insert dividers appear on hover or focus only
  (WEB_UI.md §1).
- Screenshots of every new or changed screen, in both themes at 1280px and 1440px, are committed
  under `docs/design/screenshots/<task id>/` and linked from the PR description.

## Acceptance criteria
- [ ] Tokens, fonts and icons match `docs/DESIGN.md`, and both themes load with no flash of the
      wrong theme (Playwright test: with a stored dark preference, the first paint is dark).
- [ ] The gallery shows every component above in every state, in both themes.
- [ ] Playwright visual-regression baselines and axe-core checks for the gallery, in dark and light,
      pass.
- [ ] Gallery screenshots meet the design checklist's screenshot rule.
- [ ] Design review: someone other than the agent that built it (the user, or a fresh agent
      session given only `docs/DESIGN.md`, the mock, the checklist and the screenshots) compares
      the gallery to the approved mock, and every finding is fixed or written under "Follow-ups".
- [ ] No CSP violations.

## Follow-ups
