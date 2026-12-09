# M8-13 — Desktop: WebView2 install mode on Windows

**Status:** todo
**Depends on:** M8-08
**Crates:** `datascript-desktop`, release tooling
**Diagnostic codes:** none

## Goal
Make sure the Windows installer works on machines that don't have the WebView2 runtime. Windows 11
includes it, but some Windows 10 machines don't, and the app shows nothing without it. M8-08 keeps
Tauri's default (download WebView2 during install if it's missing); this task picks the final mode.

## Scope
- Compare Tauri's WebView2 install modes for our installer: download bootstrapper (default; small,
  needs internet at install time), embedded bootstrapper, offline installer (works without
  internet, adds roughly 150 MB), and fixed runtime (we ship and update WebView2 ourselves).
- Pick one, or ship two installers (default plus an offline one for locked-down machines), and
  record why in the task file.
- Test on a clean Windows 10 VM without WebView2: online install, offline install if offered, and
  what the user sees when the download fails (a clear message, not a blank window).
- Add a line to the install docs about what the installer needs.

## Acceptance criteria
- [ ] The chosen installer(s) work on a clean Windows 10 VM without WebView2, with the results
      written down.
- [ ] A failed WebView2 download ends with a plain message that says what to do; if Tauri's
      installer template doesn't allow that, record what it shows and add a follow-up task.

## Follow-ups
