# Use SynBeat on mobile

English · [简体中文](zh-CN/team-mobile.md)

Open Team over HTTPS. From your account menu, choose the home screen installation option. Follow the browser prompt or use Share on iOS and the browser menu on Android. Plain HTTP on a private network may support browsing without installation or service workers.

## Navigate and reconnect

On small screens, open a conversation from the message list. Press Enter for a new line and tap Send to post. Use Back to return to your conversations. Open the account tab for settings.

The session stores navigation IDs by Hub, organization and account. It does not store chat text, files or approval decisions in navigation history. Signing out clears that account's navigation history. Returning to the foreground or reconnecting refreshes task progress. If startup fails while offline, retry when you have a connection.

The offline page cannot run tasks or approve operations. Remote execution requires an online, authorized device or a configured cloud sandbox. Local project originals, private memory, skills and device configuration stay on the device. Hub permissions determine which shared files you can open.

## Build Android

Use JDK 21, Android SDK Platform 36 and Build Tools 36.0.0. Set `JAVA_HOME` and `ANDROID_HOME` and run `pnpm mobile:android` for a debug APK. For a fork, configure both `SYNBEAT_RELEASE_REPOSITORY` and `SYNBEAT_APP_UPDATE_FEED_URL`. See [Android signing and updates](android-updates.md).
