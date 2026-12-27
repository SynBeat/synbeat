<h1 align="center">
  <img src="packages/team/public/icons/synbeat-mark.png" width="88" alt=""><br>
  即应 SynBeat
</h1>

<p align="center"><a href="README.md">English</a> · 简体中文</p>
<p align="center"><strong>一个可以自托管的协作空间，让你和同事、常用的 AI 智能体一起工作。</strong></p>
<p align="center">
  <a href="https://team.synbeat.app/">进入网页版</a> ·
  <a href="#连接器">连接器</a> ·
  <a href="https://github.com/SynBeat/synbeat/releases">下载客户端</a> ·
  <a href="#部署自己的-hub">自己部署</a> ·
  <a href="CONTRIBUTING.zh-CN.md">参与开发</a> ·
  <a href="https://synbeat.app/zh/">官网</a>
</p>

**在电脑上用 Codex 或 Claude Code 开始的工作，出门后可以在手机上接着做。** 通过即应的「连接器」，你可以在手机或网页的私聊中接续原会话、查看项目文件、处理审批。工具仍在你的电脑上运行。

需要一起评审时，把选好的文件发到群里，和同事、智能体一起讨论。你也可以组建智能体团队，安排分工，逐项验收成果。

![Maya 和 Leo 与智能体 Atlas、Iris 在即应群聊里一起准备用户研究简报](docs/images/workspace-zh.png)

*即应桌面浏览器界面。所有截图中的对话、任务和市场条目均为虚构示例。*

## 连接器

比如，出门前你在即应里让 Codex 跑一轮测试。路上打开手机，回到同一段对话，看看哪些测试失败了，再让它先解释原因，等你确认后再改代码。

1. **接入本机工具。** 在 Windows 或 macOS 的[桌面端](docs/zh-CN/desktop-client.md)打开「连接器」，接入已安装的 **Codex** 或 **Claude Code**，再到智能体资料页选择对应工具。
2. **选好项目。** 在私聊的「执行环境」里选择已授权的目录。可以新建会话、接续已有的命令行会话，也可以创建独立分支，尝试另一种做法。
3. **换台设备继续。** 保持电脑上的即应在线，用同一个即应账号登录手机或网页。你可以查看文件和实时回复、继续追问、批准或拒绝工具操作，也可以停止任务。

工具使用电脑上已登录的账号。新旧连接默认都允许本人远程使用，你可以在电脑的「连接器 → 远程使用」中为每个工具单独关闭。

我们计划通过连接器接入更多智能体工具和即时通讯（IM）应用。

## 从六份访谈到一次设计评审

### 多人和多个智能体，在一个群里协作

周五要做设计评审，Maya 手里有六份用户访谈。她请 Atlas 整理反馈，Leo 选定优先解决的问题，Iris 据此起草方案。评审时如果有人问「为什么先改邀请流程」，回到群里就能看到当时的讨论。

你也可以先和个人助理在私聊里推敲想法，准备好之后再选出要分享的文件，发到群里讨论。

### 给自己的智能体团队一个目标

选择 **2–8 个智能体**，写下各自的职责，再指定一个担任管家。下面的例子里，Maya 只提了一个目标：准备一页带出处的简报。管家 Atlas 把撰写建议的工作交给 Iris，自己核对访谈记录，找出支持方案的三处原文。

![研究小组里的 Atlas 和 Iris 分工核对资料、撰写建议](docs/images/agents-zh.png)

你也可以直接 @ 指定成员。担任管家不会增加操作权限。团队成员可以使用哪些技能和记忆，由你在团队会话中按需开启。

### 在工作流里安排人工验收

让即应先起草工作流，再按需要调整每一步。这里由 Atlas 核对来源，Iris 撰写简报，最后交给 Leo 验收。保存草稿后，工作流会等你确认才开始执行。

![工作流设计器中，两个智能体任务依次连接到人工审批节点](docs/images/workflow-zh.png)

### 一边讨论，一边跟进工作

把工作台固定在会话旁边，就能看到哪些事需要自己处理。Maya 还要核对三段访谈原文，Leo 已经开始评审方案。切换标签，还可以查看运行中的任务、定时任务和跟进事项。

![固定在群聊右侧的工作台，显示 Maya 的待办和 Leo 的评审进度](docs/images/workbench-zh.png)

### 在市场里挑选团队、技能和工具

浏览智能体和智能体团队，也可以为群空间添加技能和 MCP 服务。添加团队前，先看看成员分工和任务示例。图中的方案评审团队由评审管家、方案分析师和独立复核员组成。

![市场展示方案评审团队的成员职责和示例任务](docs/images/market-zh.png)

### 换到手机，接着处理同一件事

在手机浏览器里连接同一个 Hub，就能继续看群聊、查待办、处理审批。下面是上面那个用户研究群在手机上的会话和工作台。

<p align="center">
  <img src="docs/images/mobile-zh.png" width="34%" alt="手机浏览器中的用户研究群聊">
  &nbsp;&nbsp;
  <img src="docs/images/mobile-work-zh.png" width="34%" alt="手机浏览器中同一个群的工作台">
</p>

## 工作在哪里执行

**Hub** 负责同步会话、成员关系、工作记录和审批状态。登录客户端后，设备主人仍需单独授权，智能体才能在这台设备上执行工具。

| 环境 | 你可以控制什么 |
| --- | --- |
| [自托管 Hub](docs/zh-CN/hub-deployment.md) | 在自己的服务器上使用 PostgreSQL 18 部署服务，管理成员和模型访问权限。 |
| [Linux 沙箱](docs/zh-CN/linux-sandbox-beta.md) | 使用 Docker 和 gVisor 隔离工具执行，配置[出站网络权限](docs/zh-CN/cloud-network-egress.md)。 |
| [授权电脑](docs/zh-CN/desktop-client.md) | 由设备主人决定允许访问的本地目录和工具。执行时设备需要在线。 |

即应提供 Pi、DeepSeek Harness、OpenCode 和 Hermes 适配器。

实际可用的能力取决于适配器、系统平台和部署配置。了解[运行时适配器](packages/harness/src/index.ts)和[执行服务](packages/runtime-executor/src/index.ts)。

## 选择客户端

| 客户端 | 使用方式 |
| --- | --- |
| 浏览器 | [进入即应](https://team.synbeat.app/)，或打开自己部署的 Hub 地址。 |
| Windows、macOS、Linux | [桌面预览版](https://github.com/SynBeat/synbeat/releases)支持 Windows x64、Apple 芯片 Mac 和 Linux x64、arm64。参阅 [Windows 配置](docs/zh-CN/windows-desktop.md)和[桌面更新](docs/zh-CN/desktop-updates.md)。 |
| Android 和手机浏览器 | [Android 安装包与更新](docs/zh-CN/android-updates.md) · [在 Android 或 iOS 上安装网页应用](docs/zh-CN/team-mobile.md) |

Windows 预览版尚未签名。macOS 预览版采用临时签名，尚未经过 Apple 公证。

## 部署自己的 Hub

使用 [`.node-version`](.node-version) 和 [`package.json`](package.json) 指定的 Node.js 与 pnpm 版本。在终端运行以下命令，构建服务端和共享界面。

```sh
git clone https://github.com/SynBeat/synbeat.git
cd synbeat
pnpm install --frozen-lockfile
pnpm build:team
```

1. [准备 PostgreSQL](docs/zh-CN/postgresql-migration.md)。创建专用数据库和运行角色，执行迁移。
2. [配置并启动 Hub](docs/zh-CN/hub-deployment.md)。将凭据保存在仓库外。如需通过同一地址提供网页和 API，将 `SYNBEAT_TEAM_STATIC_ROOT` 指向 `packages/team/dist` 的绝对路径。
3. [创建第一个协作群](docs/zh-CN/team-first-run.md)。注册首个账号，邀请同事，配置用于生成工作流草稿的共享模型，选择已授权的执行环境，试跑一项任务。

网络受限的环境请参阅[离线部署指南](docs/zh-CN/offline-deployment.md)。

## 参与开发

还没配置模型，也可以先运行界面测试。完成构建后，安装 Chrome、Edge 或 Chromium，运行 `pnpm test:e2e:team-collaboration`。测试使用模拟 Hub，无需模型密钥。

| 想改进的功能 | 建议从这里开始 |
| --- | --- |
| 会话、工作台、翻译 | [共享界面](packages/team/src/App.tsx) |
| 群聊、工作流、数据存储 | [Hub API](packages/api/src/index.ts) · [PostgreSQL](packages/core/src/db/postgres/migrations.ts) |
| 桌面端、Android | [Electron](packages/desktop/src/main.ts) · [Capacitor](apps/mobile/capacitor.config.json) |
| 设备授权与隔离 | [本地工作区](packages/local-workspace/src/index.ts) · [本地运行时](packages/local-runtime/src/index.ts) · [安全模块](packages/security/src/index.ts) |

欢迎用中文或英文提交 Issue 和 Pull Request。[贡献指南](CONTRIBUTING.zh-CN.md)介绍了适合首次参与的改动和提交前的检查步骤。安全问题请通过[私密渠道报告](SECURITY.zh-CN.md)。

## 许可证

项目自有代码采用 [Apache License 2.0](LICENSE)。第三方组件和素材保留各自的许可证。参阅[头像素材说明](packages/team/AVATAR_ASSETS.md)。
