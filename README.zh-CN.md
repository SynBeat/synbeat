# SynBeat

[English](README.md) · 简体中文

SynBeat 是支持自托管的人与智能体协作空间。团队可以在同一会话里分配任务、审批工具调用并查看执行进度。

[官网](https://synbeat.app) · [在线使用](https://team.synbeat.app) · [版本与下载](https://github.com/SynBeat/synbeat/releases)

## 自托管与开发

使用 .node-version 和 package.json 指定的 Node.js 与 pnpm，准备 PostgreSQL。先运行以下命令构建，再按部署说明初始化数据库和配置 Hub。

```sh
pnpm install --frozen-lockfile
pnpm build:team
```

- [安装与启动 Hub](docs/zh-CN/hub-deployment.md)
- [首次使用与注册](docs/zh-CN/team-first-run.md)
- [PostgreSQL 初始化和升级](docs/zh-CN/postgresql-migration.md)
- [Linux/gVisor 部署](docs/zh-CN/linux-sandbox-beta.md)
- [桌面端](docs/zh-CN/desktop-client.md) · [Windows](docs/zh-CN/windows-desktop.md) · [移动端](docs/zh-CN/team-mobile.md)
- [离线部署](docs/zh-CN/offline-deployment.md) · [云端网络权限](docs/zh-CN/cloud-network-egress.md)

## 客户端与贡献

- [桌面更新与发布](docs/zh-CN/desktop-updates.md) · [Android 签名与发布](docs/zh-CN/android-updates.md)
- [参与开发](CONTRIBUTING.zh-CN.md) · [安全问题反馈](SECURITY.zh-CN.md) · [头像素材说明](packages/team/AVATAR_ASSETS.md)

## 许可证

项目自有代码采用 [Apache License 2.0](LICENSE)。第三方组件和素材保留各自的许可证。
