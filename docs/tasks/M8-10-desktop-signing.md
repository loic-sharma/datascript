# M8-10 — Desktop: code signing, notarization and final icons

**Status:** todo
**Depends on:** M8-07, M8-08, M6-02
**Crates:** `datascript-desktop`, CI / release tooling
**Diagnostic codes:** none

## Goal
Make desktop builds install without OS warnings. Auto-update is M8-17. Planned for near the end,
once the maintainer has the certificates.

## Scope
- **macOS:** sign with a Developer ID Application certificate, enable the hardened runtime with the
  entitlements the app actually needs, notarize and staple. Secrets in CI only.
- **Windows:** sign the installer and binary (certificate or a cloud signing service; record the
  choice).
- Doesn't wait for M8-13 (WebView2 install mode); M8-13 can land after signing, and only changes
  installer settings.
- Final icon set and file-type icons, replacing M8-03's placeholders.
- Releases still need the maintainer's approval to publish (M6-02).

## Acceptance criteria
- [ ] A signed, notarized macOS build and a signed Windows build install with no warnings.
- [ ] Where each secret lives and how to rotate it is written down for the maintainer.

## Follow-ups
