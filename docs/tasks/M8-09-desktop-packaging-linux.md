# M8-09 — Desktop packaging: Linux (AppImage and `.deb`)

**Status:** todo
**Depends on:** M8-08
**Crates:** CI / release tooling
**Diagnostic codes:** none

## Goal
Add Linux desktop builds. Lower priority than macOS and Windows (D-080).

## Scope
- Build on Ubuntu 22.04 (not `ubuntu-latest`) so the binaries run on older glibc.
- **AppImage**: runs on most distributions, and the only Linux format Tauri's updater supports
  (M8-17). Note in the download docs that it needs `libfuse2`, which recent Ubuntu does not install
  by default.
- **`.deb`**: from Tauri's bundler, with the right WebKitGTK dependencies declared.
- Not now: `.rpm` (cheap to add on request), Flatpak and Snap (their sandboxes clash with opening
  arbitrary folders as workspaces).
- Same trigger and no-publish rule as M8-08.

## Acceptance criteria
- [ ] AppImage and `.deb` from CI install and open a workspace on a clean Ubuntu 22.04 and 24.04.

## Carried over
- [ ] (from M8-01) Set `NO_STRIP=true` if building AppImage on Ubuntu 24.04 (older bundled `linuxdeploy` `strip` fails on `DT_RELR` / `.relr.dyn` sections); verify on Ubuntu 22.04 too.
- [ ] (from M8-01) Run the Linux (WebKitGTK) checks from `docs/spikes/tauri-desktop.md` (`--probe`, `--ui-probe`, `--cold-start`, and the manual checklist) on Linux and record pass/fail results in `docs/spikes/tauri-desktop.md`.

## Follow-ups
