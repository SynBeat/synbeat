# 参与 SynBeat 开发

[English](CONTRIBUTING.md) · 简体中文

Team 界面位于 `packages/team`，Hub 位于 `packages/api`。安装说明见 [README](README.zh-CN.md)。

## 本地检查

使用 `.node-version` 固定的 Node.js，以及 `package.json` 的 `packageManager` 版本：

```bash
pnpm install --frozen-lockfile
pnpm build:team
pnpm typecheck:team
pnpm test:team:ci
pnpm test:team:startup
pnpm test:e2e:team-collaboration
```

浏览器检查需要 Chrome/Edge/Chromium，可设置 `SYNBEAT_CHROMIUM_EXECUTABLE`。这些命令与 [Team CI](.github/workflows/team.yml) 对齐，不需要模型密钥；按改动补跑相关包的专项检查。真实模型与工具验收步骤见 [首次部署验收](docs/zh-CN/team-first-run.md)。

## 提交改动

- 描述用户遇到的问题、修改后的行为和实际运行的验证。未验证的平台或外部服务请明确说明。
- 涉及界面时附上截图或操作步骤；涉及数据结构时保留现有数据，并验证新建与升级路径。
- 不提交本机数据库、账号凭据、模型密钥、个人对话或验收临时目录。报告中的地址与日志按需去除私人信息。
- 功能较大时先用 Issue 说明使用场景和范围，避免与已有执行、权限或工作状态重复建设。

项目自有代码采用 [Apache License 2.0](LICENSE)。引入第三方代码或素材时，请注明来源并保留其许可证和版权声明。

## 贡献流程

首次贡献可以从文档、翻译或回归测试入手。先 Fork [SynBeat](https://github.com/SynBeat/synbeat)，克隆自己的仓库，从最新的 `main` 创建分支。只改文档时，预览排版并检查链接即可。

将分支推送到自己的仓库，再向 `SynBeat/synbeat` 的 `main` 提交 Pull Request。每次聚焦一个问题，关联相关 Issue，说明影响范围、复现步骤和测试结果。签名与更新流程使用自己的测试密钥和仓库，不要在 PR 中包含正式签名材料。涉及安全问题请遵循 [安全反馈流程](SECURITY.zh-CN.md)。
