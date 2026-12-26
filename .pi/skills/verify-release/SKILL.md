---
name: verify-release
description: Check pi-gcp-agent-platform documentation, screenshots, patch notes and npm contents after UI or behavior changes and before tagging a release.
---

# Verify release

Users should see the same setup menu in Pi and the README, and receive the advertised images and release notes in npm. Stale examples can hide opt-in settings or mislead users about defaults.

From the package root with dependencies installed, run `npm test` (Node 24 in CI; locally verified with Node 26.0.0, npm 11.12.1). For just this check: `node --experimental-strip-types --test scripts/release.test.mjs`.

1. Review `git diff b0f541537b4cc3fdecb5af7315c9a739a5fb3ea9 -- extensions scripts/release.test.mjs README.md assets package.json PATCH_NOTES.md`. Check changed commands, defaults, upgrade instructions and examples. Add user-visible changes to the newest patch notes; confirm version and intended tag agree.
2. Compare the actual `/gcp-setup` dialog with README → Run `/gcp-setup` and `assets/gcp-setup.png`. If the UI changed intentionally, recapture it, remove real identifiers and status lines, update alt text and example, and inspect affected gallery dialogs too. Only after visual review replace the expected SHA-256 in `scripts/release.test.mjs` with the reported actual digest. Never bless a mismatch just to pass.
3. If an unexpected row appears, reproduce with the fixture settings before deciding whether the command regressed or the fixture is outdated. Fix missing files, links or notes at their source. Rerun tests and `npm run smoke` before release.

**Coverage:** `extensions/gcp-agent-platform/index.ts` (`runSetupMenu`) and `capabilities.ts` (`rows`, `codemodeStatus`) checked against code at `b0f541537b4cc3fdecb5af7315c9a739a5fb3ea9`. Move both sync references forward only after rechecking the implementation and fixture at the new commit.

The test compares every row in one RPC dialog (demo-project/global, ADC, Codemode active, both models selected), binds it to the reviewed PNG, and checks local README images, Pi metadata, first release heading and summary against `npm pack --dry-run`. It does not interpret pixels, verify prose, test other configurations or check live hosting. After changing coverage, deliberately rename a menu row in a scratch copy, confirm a README mismatch, revert the scratch edit and rerun.
