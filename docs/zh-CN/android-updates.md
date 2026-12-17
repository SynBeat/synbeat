# Android 更新与发布

[English](../android-updates.md) · 简体中文

Android App 内置 Team 页面。Hub 的服务端改动通过部署 Hub 生效；App 页面及原生功能通过 APK 更新生效。覆盖升级要求应用 ID 相同、签名兼容且 versionCode 递增。旧预览包 `com.synbeat.team.preview` 与当前预览包 `app.synbeat.team.preview` 是两个独立应用。请手动安装新包并重新登录，确认本地数据已妥善保存后再决定是否卸载旧包。

## 用户流程

启动、回到前台、恢复联网时检查更新，自动请求最多每 6 小时一次；检查失败不弹窗。发现版本后显示提醒，可查看说明或稍后处理，同一版本延后 24 小时提醒。设置 → 账号和登录页也提供入口，未登录或 Hub 不可用时仍可更新。

用户点击下载后显示进度，支持取消和重新下载。下载在原生层完成，暂存于应用缓存，不携带 Hub 登录信息。只接受 HTTPS（包括重定向），校验大小、SHA-256、应用 ID、versionCode、versionName 与当前应用签名。不会安装其他应用或降级；当前实现要求签名完全相同，不支持签名轮换。

下载完成后用户点击安装。如果系统尚未允许 SynBeat 安装应用，进入系统授权页，返回后必须再次点击安装；随后由系统安装界面确认。取消系统安装可以再次点击。App 不自动安装、重启或退出；升级后的账号数据由 Android 同签名覆盖安装保留。尚未发送的内容请先保存。

普通浏览器、iOS 和桌面端不显示此 APK 更新入口。更新只检查前台状态，不声明后台常驻服务；进程被系统回收后未完成的下载需要重试，已验证 APK 在缓存未被系统清理时可继续安装。

## 版本与构建

`apps/mobile/package.json` 的 `version` 和 `synbeat.androidVersionCode` 是版本唯一来源，每次发版同时递增；Gradle 和清单生成脚本读取相同值。为版本添加 `docs/releases/android-<version>.md`，或使用 `SYNBEAT_RELEASE_NOTES_FILE` 指向更新说明。

```powershell
pnpm mobile:android --test
# APK、签名检查记录和 android-preview.json 输出至 dist/releases。
pnpm exec vitest run packages/team/src/appUpdateController.test.ts scripts/app-release.test.ts
```

`--test` 同时运行 Android 单元测试和 lint。已有 web 资源可用 `--skip-web` 仅重打 APK，正式发版请执行完整构建。其他构建机可以配置 `JAVA_HOME`、`ANDROID_HOME`，脚本不依赖 Windows 本地工具链文件；需安装 JDK 21、Android SDK 36 与 build-tools 36.0.0。

预览包继续使用 `dist/mobile-tools/debug.keystore`，可通过 `SYNBEAT_ANDROID_DEBUG_KEYSTORE` 指向已有密钥。必须备份并沿用最初分发的密钥；不要在新机器上重新生成密钥后当作原预览版更新发布。密钥文件被 Git 忽略，也不包含在发布资产中。

正式构建使用 `pnpm mobile:android --release`，要求以下环境变量，缺少时失败，绝不回退到调试签名：

- `SYNBEAT_ANDROID_RELEASE_KEYSTORE`：密钥库绝对路径。
- `SYNBEAT_ANDROID_RELEASE_STORE_PASSWORD`、`SYNBEAT_ANDROID_RELEASE_KEY_ALIAS`、`SYNBEAT_ANDROID_RELEASE_KEY_PASSWORD`。

正式包的通道为 `stable`，预览包为 `preview`。正式版使用 app.synbeat.team，预览版仍使用 app.synbeat.team.preview。两者可并存，数据和登录状态相互独立。正式签名需要长期备份，不可用预览签名代替。

## GitHub Releases

Git 提交和 push 只上传代码，不发布安装包。Releases 单独保存 APK、版本说明和更新清单。客户端不保存 GitHub token，因此仓库和发布资产必须能公开下载；仓库尚未开源时可以使用自托管 HTTPS 更新源。

默认更新地址在 `apps/mobile/package.json` 的 `synbeat.updateFeedUrl`，`{channel}` 在构建时展开。当前预览地址为 `https://github.com/SynBeat/synbeat/releases/download/android-preview/android-preview.json`，正式通道为 `android-stable/android-stable.json`。

发布前先提交并 push 代码，再从干净的提交完整构建。脚本记录构建提交；不允许发布存在已跟踪文件修改的构建，也不允许构建后换提交直接发布。使用已登录的 GitHub CLI：

```powershell
pnpm mobile:android --test
pnpm mobile:release                 # 只校验并显示计划，不上传
pnpm mobile:release --publish       # 明确执行发布
# 正式版使用 mobile:android --release，发布校验和上传也加 --release。
```

发布脚本先创建 `android-v<version>-preview`（正式为 `-stable`）草稿并上传 APK 与清单，再发布版本，最后更新固定通道 Release 中的清单。清单中的 APK URL 指向不可变的版本 Release，旧 APK 不会被替换。脚本拒绝把通道指向相同或更低的 versionCode；发布任务需串行执行。

若网络中断，版本 Release 可能已存在而通道仍指向旧版。检查 Releases 的实际状态后恢复通道上传；脚本不会覆盖已有版本 Release。更新通道清单前必须确认版本 APK 已发布、可匿名下载且哈希匹配。普通 push 的 CI 不执行此发布脚本。

Fork 仓库需同时设置 `SYNBEAT_RELEASE_REPOSITORY=owner/repo` 和 `SYNBEAT_APP_UPDATE_FEED_URL`，或修改包内默认更新地址，避免仍检查原仓库。

## GitHub Actions 发布

在 android-preview 环境配置 SYNBEAT_ANDROID_PREVIEW_KEYSTORE_BASE64，内容为原预览签名密钥库的 Base64，切勿提交到仓库。为 android-preview 和 android-publish 环境限制 main 分支并配置审批。手动运行 Android release 并选择 preview，默认仅构建、测试和保存产物。勾选 publish 后，公开仓库会在发布任务获准后用原有脚本发布并更新通道。工作流缺少密钥会直接停止。选择 stable 时使用 android-stable 受保护环境。配置 SYNBEAT_ANDROID_RELEASE_KEYSTORE_BASE64（PKCS12 原文件的 Base64）和 SYNBEAT_ANDROID_RELEASE_PASSWORD（库和私钥共用密码），别名为 synbeat。为正式环境配置 main 限制和人工审批。请单独加密备份密钥与密码。

## 自托管

构建时使用 `SYNBEAT_APP_UPDATE_FEED_URL` 指定固定 HTTPS 清单地址，`SYNBEAT_ANDROID_APK_URL` 指定本次 APK 的完整下载 URL。用户也可以在 App 的更新源设置中修改地址，留空关闭自动检查。更换源会清理旧版本信息和已下载安装包，不影响 Hub、账号或会话。

把生成的 APK 上传至版本化路径，再把 `android-preview.json` 或 `android-stable.json` 上传至固定清单路径。使用 HTTPS，允许匿名 GET；清单建议 `Cache-Control: no-cache`，APK 可长期缓存。原生请求不需要浏览器 CORS，也不需要经过用户的 Hub。

清单 schemaVersion 为 1，包含 `platform`、`appId`、`channel`、`version`、`versionCode`、`minSdk`、`url`、`size`、`sha256` 和 `releaseNotes`。这些字段由构建脚本生成，不要手工修改哈希或大小。单包上限 256 MiB，更新说明上限 20,000 字符。

## 真机验收

先安装支持更新的基线包，再用同一应用 ID 和签名发布一个更高 versionCode 的测试包。验证发现新版本、查看说明、取消下载、重试、首次安装授权、取消系统安装、再次安装，以及升级后原账号与 Hub 配置保留。另检查错误签名、损坏 APK、错误应用 ID、低版本和错误通道被拒绝；网络失败不得误报“已是最新版本”。

参考：[Android 更新约束](https://developer.android.com/google/play/app-updates)、[安装授权](https://developer.android.com/reference/android/content/pm/PackageManager#canRequestPackageInstalls())、[Capacitor 原生代码](https://capacitorjs.com/docs/android/custom-code)。
