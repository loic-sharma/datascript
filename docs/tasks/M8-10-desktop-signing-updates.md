# M8-10 — Desktop: code signing, notarization and auto-update

**Status:** todo
**Depends on:** M8-06, M8-07, M8-08, M6-02
**Crates:** `datascript-desktop`, CI / release tooling
**Diagnostic codes:** none

## Goal
Make desktop builds install without OS warnings and update themselves. Planned for near the end,
once the maintainer has the certificates.

## Scope
- **macOS:** sign with a Developer ID Application certificate, enable the hardened runtime with the
  entitlements the app actually needs, notarize and staple. Secrets in CI only.
- **Windows:** sign the installer and binary (certificate or a cloud signing service; record the
  choice).
- **Auto-update** (`tauri-plugin-updater`): generate the updater signing key once, store the
  private key as a CI secret and the public key in `tauri.conf.json`. Every installed app trusts the
  key it shipped with, so this must happen before the first build that includes the updater. Update
  manifest hosted with the releases. Check for updates on launch and from Help → Check for updates;
  never install without the user agreeing. Linux updates only for AppImage: if M8-09 has landed,
  include it here; otherwise add a "Carried over" item to M8-09.
- Doesn't wait for M8-13 (WebView2 install mode); M8-13 can land after signing, and only changes
  installer settings.
- Final icon set and file-type icons.
- Releases still need the maintainer's approval to publish (M6-02).

## Acceptance criteria
- [ ] A signed, notarized macOS build and a signed Windows build install with no warnings.
- [ ] Updating from build N to N+1 works on macOS and Windows (and Linux AppImage if M8-09 has
      landed) in a dry run.
- [ ] Where each secret lives and how to rotate it is written down for the maintainer.

## Follow-ups
