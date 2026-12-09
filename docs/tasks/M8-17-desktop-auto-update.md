# M8-17 — Desktop: auto-update

**Status:** todo
**Depends on:** M8-10, M8-14, M8-16, M6-02
**Crates:** `datascript-desktop`, CI / release tooling
**Diagnostic codes:** none

## Goal
Let installed desktop apps update themselves, with the user's agreement. Comes after signing
(M8-10): on macOS, an update to an unsigned app runs into Gatekeeper again.

## Scope
- **Auto-update** (`tauri-plugin-updater`): generate the updater signing key once, store the
  private key as a CI secret and the public key in `tauri.conf.json`. Every installed app trusts the
  key it shipped with, so this must happen before the first build that includes the updater. Update
  manifest hosted with the releases. Check for updates on launch and from Help → Check for updates.
  The launch check fails silently when offline, and a setting turns automatic checks off (for
  air-gapped or managed machines);
  never install without the user agreeing. Linux updates only for AppImage: if M8-09 has landed,
  include it here; otherwise add a "Carried over" item to M8-09.
  (Help → Check for updates is a new item in M8-16's Help menu.)
- Installing an update and relaunching goes through M8-14's close handshake for every open
  window first, so no pending edit is lost.
- Releases still need the maintainer's approval to publish (M6-02).

## Acceptance criteria
- [ ] Updating from build N to N+1 works on macOS and Windows (and Linux AppImage if M8-09 has
      landed) in a dry run.
- [ ] Declining an update leaves the app as it was; a failed download says so in plain words.
- [ ] Where the updater key lives and what happens if it is lost is written down for the
      maintainer.

## Follow-ups
