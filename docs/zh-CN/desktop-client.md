# Team 桌面客户端

[English](../desktop-client.md) · 简体中文

## 产品与代码边界

Web 与 Desktop 是同一个 Team 平台的不同入口，使用同一 Hub 的账号、群聊、任务和成果。桌面管理本机私人数据及任务执行；SQLite 随 Electron 内置，无需额外部署 Hub 或数据库服务。私人配置与技能已独立落盘，群身份保留兼容；登录仍依赖 Hub。

```mermaid
flowchart LR
  W[Web 入口] --> UI[共享 Team 界面]
  D[独立 Desktop 应用] --> UI
  UI --> H[Hub：账号、群聊、任务与成果]
  D --> P[本机会话 / 私人记忆 SQLite]
  D --> F[自动托管文件：私聊与文件中心同源]
  D --> L[旧目录授权兼容模块]
  D --> E[本机 Executor / Pi / Seatbelt]
  E --> M[受限模型通道]
  M --> H
```

| 包 | 负责 | 不负责 |
| --- | --- | --- |
| `packages/team` | 共享界面与用户工作流程 | Node、设备凭据和本机路径解析 |
| `packages/desktop` | Electron 生命周期、登录、本机 SQLite/文件服务、Hub 通信、preload 与窗口策略 | Hub 服务、具体 Harness 执行循环 |
| `packages/local-workspace` | 本机目录授权、私有描述、恢复、撤销、目录桥接与窄 IPC 适配 | 服务端业务、数据库、具体 Harness |
| `packages/local-runtime` | 共用 MacSandbox 原生进程隔离、临时资源和停止清理 | Hub 业务、具体 Harness 循环 |
| `packages/types` | 共享公共协议 | 平台实现与秘密 |
| `packages/api` | Hub、执行调度与现有服务端能力 | 桌面分发 |

现有 `api/src/local` 下相应文件保留兼容导出；真实目录与 IPC 实现位于 `local-workspace`，MacSandbox 位于 `local-runtime`，API 与 Desktop 复用它。Harness 在独立 Executor 子进程内加载；桌面主进程构建仍拒绝打入 API/core/harness 实现，不启动本机 Hub。

## 登录与通信

应用加载随构建附带的 Team 静态资源，页面固定为 `synbeat://team/index.html`。页面只能访问同源资源及 `/api/`；主进程将私人数据接口交给本机服务，群协作等接口转发到启动时确定的唯一 Hub，不提供任意 URL、任意请求头或任意本机执行入口。

登录请求由主进程发送到 Hub，再用 `/auth/me` 核实身份。用户 token 只在主进程内存中，登录响应投影为公开身份；不进入 renderer、localStorage、工作目录或磁盘。普通浏览器入口沿用原有认证方式。主进程保留 SSE 流式响应；Hub 的 WebSocket 通知由主进程接收，并通过固定消息频道转给页面。

退出、切换组织、窗口关闭或主文档重新加载时，先停止本机执行、撤销模型通道，再关闭数据库、目录桥接及网络连接。账号替换前先停止旧授权，新的目录宿主必须使用 Hub 核实后的设备/组织/用户身份。当前没有“记住登录”，重启或重新加载后需要重新登录；目录描述仍可在认证后恢复。

窗口开启 context isolation、renderer sandbox，关闭 Node integration、webview 与窗口派生；拒绝额外权限、跨页面导航和非应用源请求。当前也拒绝自动下载和打开外链。以上是原型的明确边界，不是完整发布安全认证。

## 启动开发版

安装工作区依赖后，Electron 官方二进制若未通过安装脚本下载，可显式运行：

```sh
pnpm --filter @synbeat/desktop exec node node_modules/electron/install.js
pnpm desktop:build
SYNBEAT_DESKTOP_HUB_URL=http://127.0.0.1:8000 pnpm desktop:start
```

企业或远程 Hub 使用 HTTPS；HTTP 默认只允许本机回环地址。Windows 的例外配置见 [Windows 桌面版](windows-desktop.md)。Hub 地址由可信启动配置提供，不能由消息或网页参数更改。默认连接本机 8000 的 Hub；客户端本身不会启动服务器。

`SYNBEAT_DESKTOP_DATA_DIR` 仅供未打包开发版指定隔离测试目录。默认数据在 Electron 的应用数据目录；本机资料和目录描述按 Hub、组织和账号分区，避免不同 Hub 上碰巧相同的用户 ID 混用授权。私人工作文件自动保存在受管文件根下，真实路径不返回页面。旧“已有文件夹”选择器仅保留底层兼容，正常聊天不再展示。

打包、签名和更新通道配置见[桌面更新与发布](desktop-updates.md)。
