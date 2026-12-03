# M4-17 — Web UI: tab pinning, Outline & Scope

**Status:** done — implemented tab pinning (pin/unpin button, pinned tabs grouped at the left, right-click & tab-bar batch close actions protecting pinned and unsaved tabs) and the Outline & Scope right-pane inspector tabs (`web/`).
**Depends on:** M4-09, M4-04
**Crates:** `web/`
**Diagnostic codes:** none

## Goal
Tab pinning, plus the Outline and Scope inspector tabs
([WEB_UI.md §4.2–§4.3](../WEB_UI.md#43-right-pane--contextual-inspector-collapsed-by-default)).
Split out of M4-05. The multi-file tab bar itself moved into M4 v1 (M4-02, D-069).

## Scope
- **Tab pinning**: pin and unpin tabs in M4-02's tab bar, with a pin button and pinned tabs kept
  at the left (M4-05, which depends on this task, adds the palette commands; the `Alt+W` close
  chord is also M4-05's).
- **Outline & Scope inspector tabs** ([WEB_UI.md §4.3](../WEB_UI.md#43-right-pane--contextual-inspector-collapsed-by-default)).

## Acceptance criteria
- [x] Playwright tests for pinning (pinned tabs stay at the left and survive closing others) and the
      Outline and Scope tabs (jumping to a heading, a cell, a `let`'s defining cell).

## Carried over
- [x] (from M4-22) Build every screen this task adds from M4-22's tokens and components, meet [M4-22's design checklist](M4-22-web-design-system.md#design-checklist) in both themes, and attach screenshots of the new screens in both themes (1280px and 1440px) plus Playwright visual-regression baselines to the PR.

## Follow-ups
- (verified) `M4-05` can wire its Command Palette pin/close-other/close-unpinned actions directly onto `useOpenTabs`'s `handleTogglePinTab`, `handleCloseOtherTabs`, and `handleCloseUnpinnedTabs`, and `requestTabClose` already skips pinned tabs for `Alt+W`.
