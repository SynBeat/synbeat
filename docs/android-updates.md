# Sign and distribute Android updates

English · [简体中文](zh-CN/android-updates.md)

The APK contains the Team UI. Deploy Hub changes on the server and distribute UI and native changes through an APK. In-place upgrades require the same application ID, a compatible signing key and a higher version code. The legacy `com.synbeat.team.preview` and current `app.synbeat.team.preview` install separately. Sign in again and check local data before removing the old app.

The app checks on startup, foregrounding and reconnection, at most once every six hours automatically. Downloads use HTTPS without Hub credentials. The client verifies size, digest, identity, version and signing certificate before opening Android's installer. Android may require permission to install apps from this source. Return to SynBeat and tap Install again. Save drafts before updating.

## Build and sign

Follow [Android setup](team-mobile.md). Increase both `version` and `synbeat.androidVersionCode` in `apps/mobile/package.json` and add `docs/releases/android-<version>.md` or set `SYNBEAT_RELEASE_NOTES_FILE`. Build and test the preview with the following commands.

```sh
pnpm mobile:android --test
pnpm exec vitest run packages/team/src/appUpdateController.test.ts scripts/app-release.test.ts
```

The APK and verification metadata go to `dist/releases`. Reuse the original preview keystore via `SYNBEAT_ANDROID_DEBUG_KEYSTORE` or `dist/mobile-tools/debug.keystore`. Keep an encrypted backup.

For `app.synbeat.team` on the stable channel, set `SYNBEAT_ANDROID_RELEASE_KEYSTORE` to an absolute path and supply `SYNBEAT_ANDROID_RELEASE_STORE_PASSWORD`, `SYNBEAT_ANDROID_RELEASE_KEY_ALIAS` and `SYNBEAT_ANDROID_RELEASE_KEY_PASSWORD`. Run `pnpm mobile:android --release --test`. Keep stable keys separate from preview keys.

## Publish

For forks set both `SYNBEAT_RELEASE_REPOSITORY=owner/repo` and `SYNBEAT_APP_UPDATE_FEED_URL`. The default URL in `apps/mobile/package.json` expands `{channel}` to preview or stable. Ensure anonymous downloads work.

Run `pnpm mobile:release` to validate without uploading. Use `pnpm mobile:release --publish` to publish. Add `--release` to both commands for stable. The script publishes the versioned release before promoting its manifest to the channel. Serialize release jobs. If interrupted, check the published APK and digest before repairing the channel.

In GitHub Actions, restrict environments to main and require approval. Store the original preview keystore as `SYNBEAT_ANDROID_PREVIEW_KEYSTORE_BASE64` in `android-preview`. In `android-stable` set `SYNBEAT_ANDROID_RELEASE_KEYSTORE_BASE64` to the Base64 PKCS12 contents and `SYNBEAT_ANDROID_RELEASE_PASSWORD` for both store and key with alias `synbeat`. Protect `android-publish`. Run the Android workflow without publishing first.

## Self-host and test

Set `SYNBEAT_APP_UPDATE_FEED_URL` and `SYNBEAT_ANDROID_APK_URL` to HTTPS URLs. Upload the immutable APK first, then serve the channel JSON with revalidation. The schema version is 1. Include `platform`, `appId`, `channel`, `version`, `versionCode`, `minSdk`, `url`, `size`, `sha256` and `releaseNotes`. The limits are 256 MiB per APK and 20,000 characters for notes.

Test a real upgrade, cancellation, retry and account retention. Verify that mismatched signatures, application IDs, channels, corrupt files and downgrades are rejected.
