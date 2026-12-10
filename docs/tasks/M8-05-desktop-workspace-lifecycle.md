# M8-05 — Desktop: welcome screen, folder picker and recent workspaces

**Status:** todo
**Depends on:** M8-03
**Crates:** `datascript-desktop`, `web/`
**Diagnostic codes:** none

## Goal
Let a user open the app without a terminal: pick a folder, reopen recent ones, and have several
workspaces open at once, each in its own window with its own server.

## Scope
- **Welcome window** (label `welcome`, matching M8-03's capability file) shown when the app starts
  with no folder. It gets the same navigation lockdown as workspace windows (only its own bundled
  page; nothing dropped on it can navigate it). Contents: "Open folder…" (native picker,
  `tauri-plugin-dialog`), a recent-workspaces list (name, path, last opened; remove from list), and
  a clear message for a recent folder that no longer exists. Build it as a small separate entry in
  `web/` that follows M4-22's design system, loaded from the app's bundled assets so its native
  calls do not need the `remote.urls` capability (M8-01 findings). Build it with its own script
  (e.g. `npm run build:welcome`) into the gitignored `web/dist-welcome/` that `build.frontendDist`
  points at, never into `web/dist` (the server already embeds the full SPA). M8-03's `build.rs`
  placeholder keeps workspace builds compiling when it hasn't been built.
- **Design:** match [docs/design/mock/welcome.html](../design/mock/welcome.html) (approved by the
  maintainer on 2026-12-09). It shows every state (first launch, recent list, missing folder,
  large-folder warning, opening, can't open) in both themes and on macOS and Windows, and its notes
  say what each state decides; this task settles the questions they leave open. Dropping a folder on the window opens it: handle Tauri's native
  drag-and-drop event in Rust, which keeps the navigation lockdown intact.
- **Recent workspaces** stored as JSON in the OS config dir, next to the server prefs
  (`datascript-server/src/prefs.rs` picks that dir). Capped list, newest first. Honour
  `DATASCRIPT_CONFIG_DIR` as `ds ui` does (`crates/datascript-cli/src/main.rs`), so tests (M8-11)
  never touch a developer's real config.
- **Very large folders:** opening the home folder itself or a filesystem root (`/`, `C:\`) makes
  the file watcher scan everything. Show a plain warning that suggests a subfolder, and let the
  user continue. Only those folders get the warning, not other large folders (no file count).
- **One window and one server per workspace.** Opening a folder that is already open focuses its
  window. Each new workspace window gets a fresh, never-reused label (M8-03's capability rule). Closing a workspace window stops its server (M8-14 later makes that wait for pending
  saves); closing the last one returns to the welcome
  window (Windows/Linux) or keeps the app running with no window (macOS convention). On macOS,
  handle `RunEvent::Reopen` (clicking the Dock icon) by showing the welcome window when no window
  is visible (`!has_visible_windows`), so the user is never left with no window and, before M8-16,
  no menu to open one. Keeping the app alive with no window needs `api.prevent_exit()` on
  `RunEvent::ExitRequested` when `code` is `None` (macOS only). That path only keeps the app
  alive; it never runs a quit (M8-14 owns quitting).
- Reopen the last workspaces on launch (on by default; a setting to turn it off can come later).
  Not when the app was launched with an explicit folder argument (M8-03, used by M8-11's tests).
  On macOS a double-clicked file arrives as `RunEvent::Opened` after `setup()`, not in the
  arguments, so decide whether to reopen only once that event has had its chance, not inside
  `setup()`. `Opened` can even arrive after `RunEvent::Ready`; use the ordering M8-01 recorded
  (e.g. wait briefly after `Ready` before reopening).
  Not when the app was launched to open a file (M8-07): then only that file's workspace opens.
  A folder that no longer exists is skipped (and marked in the recent list), not treated as a
  fatal startup error; if none remain, show the welcome window.
- **Session cookies:** apply M8-01's finding on stale `ds_session_<port>` cookies (an ephemeral
  data store per workspace window, or clearing the cookie on close).
- **The welcome window closes** once a workspace window has opened from it. It comes back when the
  last workspace window closes (Windows/Linux), from the Dock (macOS, above), and later from
  File → Open Folder… (M8-16).
- Window title shows the workspace name.
- Build the welcome window from M4-22's tokens and components and meet
  [M4-22's design checklist](M4-22-web-design-system.md#design-checklist) in both themes.
- Out of scope for now: a sample workspace or "New notebook…" on the welcome window (decided in
  planning, 2026-12-05; add a task if first-time users need it).

## Constraints
- This task does not touch `WorkspaceShell.tsx`; the close handshake is M8-14.
- M8-07 also routes files to workspace windows; run M8-05 first and keep the window registry in
  one module M8-07 can extend.

## Acceptance criteria
- [ ] Rust tests for the recent-workspaces store (add, dedupe, cap, missing folder) and the window
      registry (open, focus existing, close stops server).
- [ ] Screenshots of the welcome window in both themes attached to the PR.
- [ ] Any new use of origin-keyed browser storage in `web/` is listed in WEB_UI.md §6 with why it
      is safe to lose (D-080's storage rule).
- [ ] Manual check on macOS and Windows written up in the PR.

## Carried over
- [ ] (from M8-01) Create every workspace window with `.incognito(true)` so `ds_session_<port>` cookies do not persist or accumulate across launches on `127.0.0.1`. On Windows WebView2, open incognito windows share one InPrivate profile (so concurrent windows still send each other's cookies on `127.0.0.1`, which is acceptable because both servers belong to this process, ignore mismatched `ds_session_<port>` names, write nothing to disk, and clear when all windows close); do **not** call `clear_all_browsing_data()` when closing a single workspace window.
- [ ] (from M8-01) Buffer `RunEvent::Opened` URLs received **before** `RunEvent::Ready` on macOS (observed on a single cold LaunchServices launch: `Opened` at `+75 ms`, `Ready` at `+179 ms`). Any brief post-`Ready` grace window (e.g. ~100–200 ms) before reopening last workspaces is an unmeasured heuristic, not a tested bound.

## Follow-ups
