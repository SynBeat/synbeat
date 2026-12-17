# 桌面预览版更新与发布

[English](../desktop-updates.md) · 简体中文

Windows x64（安装版和便携版）、macOS arm64 和 Linux x64 / arm64 共用 Electron 主进程的更新检查。旧版需手动安装一次含此功能的包。帮助 → 更新设置可查看版本、更新源，切换预览版 / 稳定版或关闭自动检查。当前发布工作流仅生成预览版，稳定版通道留给正式签名包。没有清单时手动检查会提示无法检查。

打包版在窗口获得焦点时检查，保持前台期间每 5 分钟判断一次是否已满 6 小时。设备忙时跳过自动提示。检查失败静默，手动检查不受频率限制。“稍后”推迟同版本提醒 24 小时。选择下载后可在帮助菜单取消，系统任务栏或 Dock 显示进度。安装包保存在下载目录下的独立 SynBeat 子目录。客户端先用内置 Ed25519 公钥验证清单签名，再按大小和 SHA-256 校验下载文件。未签名的旧清单会被拒绝。请先结束任务并退出应用，再运行安装程序、完整解压 ZIP 到新目录或用系统包管理器安装 deb。Windows 未签名，macOS 只有临时签名，系统可能阻止运行。哈希校验只能验证文件与清单一致，不能证明发布者身份。

更新不使用 Hub 凭据。主进程使用 Node fetch 直接请求 HTTPS，不继承 Hub 专用代理选择逻辑。默认读取 GitHub Releases 的 desktop-preview/desktop-preview.json。Fork 在打包时设置 SYNBEAT_RELEASE_REPOSITORY=owner/repo，工作流自动使用当前仓库。自托管可在启动时设置 SYNBEAT_DESKTOP_RELEASE_BASE，例如 https://downloads.example.org/synbeat/，需保留末尾斜杠和相同的通道、版本目录结构。旧的 SYNBEAT_DESKTOP_UPDATE_FEED_URL 仅用于已签名 macOS 原生更新。

## 发布流程

1. 先将工作流合入默认分支，保护 desktop-v* 标签和仓库写权限。仓库及资产须允许匿名下载。固定通道需要可替换清单资产，启用 Release 不可变策略时请改用独立的可写通道服务。
2. 修改 packages/desktop/package.json 中的 version，使用递增的 x.y.z，并编写 docs/releases/desktop-x.y.z.md。推送对应的 desktop-vx.y.z-preview 标签。Actions 分平台打包、测试，全部成功后创建预发布草稿。
3. 在草稿中检查一个 Windows 安装程序、两个 ZIP、两个 deb、SHA256SUMS、desktop-preview.json 和发布说明。用各平台真实环境验收启动、登录、执行任务、退出和手动覆盖升级。验证数据和权限保留后，由维护者在 GitHub 网页发布预发布版本。
4. 发布事件会重新下载并核对资产，拒绝相同或更低版本，最后更新 desktop-preview 的清单。检查 Actions 的 promote 结果，匿名访问清单和安装包。不要用工作流默认令牌代替人工发布草稿，否则可能不触发发布事件。
5. 如有问题，撤下有问题的通道清单并发布更高版本修复。客户端不会降级。不要替换已发布版本的安装包。

本地验证可运行 `pnpm exec vitest run packages/desktop/src/releaseFeed.test.ts packages/desktop/src/updates.test.ts`。在 dist/releases 放齐五个指定名称的包后，运行 `node scripts/desktop-feed.mjs desktop-v0.1.0-preview`（按当前版本替换标签）生成待签名清单与校验文件，再运行 node scripts/sign-desktop-feed.mjs <私钥路径> 签名。两步均不上传。

## 发布密钥和安装程序

在 desktop-signing 环境把 Ed25519 PKCS8 PEM 全文保存为 SYNBEAT_DESKTOP_SIGNING_KEY。限制环境只接受受保护的发布标签，要求维护者审批。客户端信任 packages/desktop/src/releaseSignature.ts 中的公钥。分支项目应生成自己的密钥并替换公钥。签名脚本会拒绝不匹配的私钥。私钥泄露或遗失时需通过可信渠道分发含新公钥的客户端。

Windows x64 安装程序使用 NSIS 3。打包完成后运行 `node scripts/windows-installer.mjs`，可用 MAKENSIS 指定编译器。安装到当前用户的 LocalAppData/Programs/SynBeat，创建开始菜单快捷方式和卸载项。升级前退出程序，卸载不删除用户数据。安装版只接收 setup.exe，便携版只接收 ZIP。
