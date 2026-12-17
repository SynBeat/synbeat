# Windows 桌面预览版

[English](../windows-desktop.md) · 简体中文

Windows x64 版本使用 Electron 主进程和 Team 界面，并通过 Hub 登录。

## 构建与启动

系统代理/PAC 自动生效，环境变量可覆盖；localhost、内网和 Tailscale 默认直连。

在 Windows x64 安装工作区依赖后执行：

```powershell
pnpm desktop:package
& '.\dist\desktop\SynBeat Windows x64\SynBeat.exe'
```

构建脚本自动选择 Windows 路径，下载官方 Node 24.22.1 Windows x64 压缩包并检查固定 SHA-256。依赖复制成普通目录，不包含指向开发机的 junction，也不要求用户启用 Developer Mode。运行时附带文件摘要清单，启动时验证平台、架构、入口、原生进程助手和所有运行时文件。

界面和登录不等待执行器准备。约 1.9 万个运行时文件在后台完整校验，首次智能体任务可能等待数分钟，之后才允许启动执行器；退出登录或取消任务可以中断等待，校验失败不会回退到未校验执行。群执行节点注册也在准备完成后进行，不阻塞登录。打包流程额外使用 Electron 自身的 Node 检查主进程 CommonJS 依赖，防止入口错误直到启动窗口时才暴露。

群聊本机执行需要同步更新 Hub 服务端的节点能力校验，接受 `win32 / windows-native / PowerShell / pi` 以及本机授权状态。先更新 Hub，再更新 App；旧 Hub 会拒绝新版能力声明。服务端保留旧 Windows 能力格式的读取兼容，升级旧 App 不会自动放宽权限。

这是未签名的便携预览目录；移动或分发时必须保留整个目录。另可构建当前用户使用的 NSIS 安装程序。两种预览包均支持[检查更新与下载校验](desktop-updates.md)，目前尚无 Authenticode 签名。运行时只需要普通读取与执行权限，项目只需当前用户原本拥有的文件访问权限。安装盘符不决定可访问的项目盘符。

Hub 默认使用 `http://127.0.0.1:8000`，也可在登录页配置服务器，或由可信启动环境提供：

```powershell
$env:SYNBEAT_DESKTOP_HUB_URL = 'https://your-team-hub.example'
& '.\dist\desktop\SynBeat Windows x64\SynBeat.exe'
```

远程 HTTP 必须由设备主人逐个授权。在 `packages/desktop/trusted-hubs.json`（本机配置，Git 忽略）设置以下内容后重新构建；打包时会复制到 `resources/app/trusted-hubs.json`。已打包目录也可直接由设备主人编辑该文件并重启应用：

```json
{"version":1,"httpOrigins":["http://hub.example:18080"]}
```

授权严格匹配协议、主机和端口，不接受通配符、网段、路径或账号。它只解除连接限制；服务器仍由登录页选择，不会自动向可信清单中的地址发送账号。主进程网关、连接设置和工作区连接使用同一份授权。没有清单时继续只允许 HTTPS 与本机 HTTP。

正常运行不需要系统 Node/Python、Docker、WSL 或 .NET SDK。原生助手在构建时使用 Windows 自带 .NET Framework 编译器编译，运行依赖 Windows 的 .NET Framework 4.x。可使用可信命令行选项 `--user-data-dir=<绝对路径>` 启动独立数据目录，适合验收。
