# PostgreSQL 初始化与升级

[English](../postgresql-migration.md) · 简体中文

SynBeat Team Hub 使用 PostgreSQL。部署前准备一个专用数据库、一个迁移所有者账号和四个不同的受限运行账号。让迁移账号拥有专用数据库及其应用 schema。运行账号需要 LOGIN 和数据库连接权限，且不应拥有超级用户、建库、建角色或绕过行级安全策略的权限。

## 首次安装与升级

使用 PostgreSQL 18。空数据库只需执行一次命令即可建立表、索引、函数和权限策略，初始版本为 `1 initial_schema`。之后升级时运行相同命令，系统会核对校验值，只执行待应用的版本。

第 2 版迁移撤销 `PUBLIC` 对 `public` 模式的 `USAGE` 权限。迁移命令会为已配置的运行角色显式授予模式访问权限。

安装锁定依赖后，以迁移账号的连接串设置 `SYNBEAT_PG_MIGRATION_URL`。将四个角色变量设为已创建的运行账号名称：

| 变量 | 示例角色 |
| --- | --- |
| `SYNBEAT_PG_IDENTITY_ROLE` | `synbeat_identity` |
| `SYNBEAT_PG_RUNTIME_ROLE` | `synbeat_runtime` |
| `SYNBEAT_PG_MODEL_ROLE` | `synbeat_model` |
| `SYNBEAT_PG_EXECUTION_MAINTENANCE_ROLE` | `synbeat_maintenance` |

在仓库根目录运行以下命令，初始化数据库并给四个运行角色分配应用权限。

```sh
pnpm postgres:migrate
```

`appliedVersions` 为空表示结构已经是最新版本。启动 Hub 前请确认输出中有 `rolesConfigured: 4`。已有部署升级前，先备份数据库和 Hub 文件，并在独立环境验证恢复。迁移完成后，以四个运行账号配置 Hub，避免把迁移连接串带入服务环境。

## 启动并验证

按 [Hub 部署](hub-deployment.md) 准备运行配置。Hub 启动时检查迁移版本和校验和。通过 `GET /api/hub/health` 确认 `storage` 为 `postgres`。通过 `executionReady` 确认当前实例是否可执行云任务。

开发者可运行 `pnpm test:team:startup` 验证迁移及启动，或用 `pnpm test:postgres` 运行 PostgreSQL 集成测试。测试需要本地 PostgreSQL 工具，或通过 `SYNBEAT_PG_TEST_ADMIN_URL` 指向专用测试实例。请为测试使用与业务数据库隔离的实例。
