# Publish desktop preview updates

English · [简体中文](zh-CN/desktop-updates.md)

Windows x64, macOS arm64 and Linux x64 and arm64 use the Electron updater. Install an update-capable version manually first. Use Help to check for updates, change channels, cancel downloads or turn automatic checks off. The release workflow currently publishes previews.

The client checks on focus and periodically while active, with six hours between automatic checks. Deferring a version suppresses reminders for 24 hours. Downloads use HTTPS without Hub credentials. The app verifies the Ed25519 signature on the manifest and checks file size and SHA-256. Quit before running the installer, unpacking a ZIP into a new directory or installing a deb. Windows previews are unsigned. macOS builds are ad hoc signed and have not been notarized.

## Prepare a release

1. Protect `desktop-v*` tags, repository write access and the `desktop-signing` environment. Require approval. Store the Ed25519 PKCS8 PEM in `SYNBEAT_DESKTOP_SIGNING_KEY`. Forks must generate a key pair, replace the public key in `packages/desktop/src/releaseSignature.ts` and set `SYNBEAT_RELEASE_REPOSITORY=owner/repo`.
2. Increase `version` in `packages/desktop/package.json`. Add `docs/releases/desktop-x.y.z.md` and push the matching `desktop-vx.y.z-preview` tag. The workflow creates a draft after the platform builds and tests succeed.
3. Check the Windows installer, two ZIP files, two deb files, `SHA256SUMS`, `desktop-preview.json` and release notes. Test sign-in, execution, exit and upgrades on each platform. Publish the draft manually in GitHub so the release event triggers promotion.
4. Check the promotion job and anonymous downloads. The channel must allow manifest replacement. For immutable releases use a separate writable channel service. Set `SYNBEAT_DESKTOP_RELEASE_BASE` to its HTTPS base URL with a trailing slash and retain the channel and version paths.

## Local verification

With the five packages in `dist/releases`, substitute your version and key path below. These commands do not upload files.

```sh
pnpm exec vitest run packages/desktop/src/releaseFeed.test.ts packages/desktop/src/updates.test.ts
node scripts/desktop-feed.mjs desktop-v0.1.0-preview
node scripts/sign-desktop-feed.mjs /secure/path/desktop.pem
```

Build the Windows installer with NSIS 3 and `node scripts/windows-installer.mjs` after packaging. Set `MAKENSIS` if needed. It installs per user and preserves user data on uninstall. Back up signing keys offline. If a signing key is compromised, distribute a client with a new public key through a trusted channel.
