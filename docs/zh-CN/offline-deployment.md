# SynBeat 内网 / 离线部署

[English](../offline-deployment.md) · 简体中文

## 交付原则

SynBeat 的运行镜像必须包含 Hub、Runtime Gateway、Pi/DSH 适配器以及已经构建好的运行时依赖。部署后的服务不应执行 `pnpm install`，也不应依赖公网 npm、GitHub 或外部模型 API。

需要区分三类东西：

1. SynBeat 业务代码和构建产物。
2. Pi AI、DSH SDK、DSH 运行时和插件等执行依赖。
3. 企业内网可访问的模型服务和密钥注入。

把 DSH SDK 放进镜像并不会自动让模型离线；完全隔离网络时，Provider 必须指向企业内网模型网关或本地模型服务。

## 推荐构建流程

在可联网的构建机执行：

```bash
cd /path/to/SynBeat
pnpm install --frozen-lockfile
pnpm build:team
```

将构建产物、锁定的运行时依赖和工作区链接一起部署，保留 pnpm 的依赖目录结构。Team 静态页面位于 `packages/team/dist`。构建时保留 `patches/`，pnpm 会应用 DSH 新建文件权限补丁。镜像内可通过 `SYNBEAT_DSH_BIN` 和 `SYNBEAT_DSH_HOME` 指定运行时路径。

## 部署前检查

在最终镜像内执行：

```bash
pnpm offline:check
```

脚本检查 Harness 构建产物、`@agentclientprotocol/sdk` 的模块解析和显式指定的 `SYNBEAT_DSH_BIN` 文件。未发现密钥或指定的 DSH Home 时会发出警告。它不会启动 DSH 或连接模型服务，请另行验证实际调用。

## 凭证与数据边界

- 不把 API Key 写入 Git、镜像层、Catalog 包或数据库导出。
- 通过企业 Secret、systemd EnvironmentFile 或容器编排平台注入密钥。
- DSH ACP 子进程使用清洗后的父环境，只注入当前 Provider 的 Secret；部署时仍需审查非 Secret 环境变量与 `NODE_OPTIONS` 等进程级策略。
- PostgreSQL、Blob 存储和 DSH Home 应使用持久化卷，并纳入备份与权限策略。
- 离线环境的 Catalog 包、模型包和运行时包都应有版本、校验值和来源记录。

## 上线验收

至少执行以下回放：

1. Pi 普通聊天和一次工具调用。
2. DSH 普通聊天和一次工具调用。
3. Work Item 的 Agent 节点执行并写回任务频道。
4. 取消、超时、失败重试和 Session 恢复。
5. Catalog 撤销后，新 Run 被拒绝，历史 Run 仍能查询能力快照。
6. 两个 Organization 和两个 Workspace 之间的数据、事件、文件和通知不能互相读取。
