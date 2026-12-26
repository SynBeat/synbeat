# 部署 SynBeat Team Hub

[English](../hub-deployment.md) · 简体中文

1. 使用仓库指定的 Node.js 和 pnpm 版本，执行 `pnpm install --frozen-lockfile` 和 `pnpm build:team`。
2. 按 [PostgreSQL 初始化指南](postgresql-migration.md) 创建角色并应用迁移。
3. 将 [Hub 环境变量模板](../../deploy/hub-postgres.env.example) 复制到仓库外，将四个连接串换成运行角色的连接串。设置随机且稳定的 `HUB_SECRET_KEY`。
4. 设置模型凭据加密密钥。用 `openssl rand -base64 32` 生成密钥，将它填入 `SYNBEAT_MODEL_CREDENTIAL_KEYS` 中对应当前活动 ID 的值。轮换时保留可解密现有记录的旧密钥。
5. 创建由 Hub 账号拥有的数据目录和工作区。可将 `SYNBEAT_TEAM_STATIC_ROOT` 设置为 `packages/team/dist` 的绝对路径，由 Hub 同时提供网页和 API。

从源码根目录启动：

```sh
node --env-file=/srv/synbeat/hub.env packages/api/dist/index.js
curl -fsS http://127.0.0.1:8000/api/hub/health
```

通过 HTTPS 对外提供服务时，将 `SYNBEAT_HUB_PUBLIC_URL` 改为用户访问的地址，并用 [Nginx 示例](../../deploy/nginx/synbeat-team.conf.example) 配置代理。首次注册与组织邀请见 [Team 首次使用](team-first-run.md)。

## 升级 Hub 与连接桌面工具

升级前备份数据库和 Hub 文件，按 [PostgreSQL 升级指南](postgresql-migration.md) 在启动新版 Hub 前运行 `pnpm postgres:migrate`。沿用部署时的 `SYNBEAT_PG_RUNTIME_ROLE` 和 `SYNBEAT_PG_EXECUTION_MAINTENANCE_ROLE`，确保迁移脚本把新函数的执行权限授予对应角色。先更新 Hub，再更新桌面端。

0.1.4 要求数据库迁移到 v11。从 0.1.3 升级时，迁移命令会依次应用 v4 到 v11。活动列表会排除已归档工作区和已删除的群。桌面端确认原生进程已停止后，只有受影响的会话需要等待复核，切换目录也不会解除限制。未确认停止时，智能体和工作目录仍保持占用。

请等正在执行的任务结束后再重启 Hub。先更新 Hub 和网页，再更新桌面端与 Android。各端更新后，长会话分块加载，工具详情按需读取。为了兼容旧客户端，请在反向代理上为桌面端回传中继响应的接口允许至少 12 MiB 的请求体，其他接口沿用原有限制。

手机和电脑通过 HTTPS 连接同一个 Hub，无需处于同一局域网。中继把待处理请求保存在内存中，两端的请求必须到达同一个 Hub 进程。最简单的做法是运行单个 API 实例。只按客户端 IP 或 Cookie 保持会话无法保证这一点。

各层反向代理都要允许 WebSocket 升级，关闭流式响应缓冲，将上游读取超时设为至少 60 秒。连接断开后桌面端会回到 HTTP 轮询。排查问题时可设置 `SYNBEAT_NODE_WEBSOCKET=false` 强制使用轮询。每个 Hub 进程还会占用一个独立的 PostgreSQL 连接接收事件通知，设置 `SYNBEAT_EVENT_NOTIFY=false` 可改用定时发布。

## 执行授权签名

使用独立的 Ed25519 密钥为每个部署签名。云执行需要显式配置私钥，向执行器下发公钥。开发者调试需要签名的功能时也应生成独立密钥。

```sh
openssl genpkey -algorithm ED25519 -out run-grant-private.pem
openssl pkey -in run-grant-private.pem -pubout -out run-grant-public.pem
```

将私钥内容以 PEM 格式通过密钥管理系统注入 `SYNBEAT_RUN_GRANT_PRIVATE_KEY`，验证方使用 `SYNBEAT_RUN_GRANT_PUBLIC_KEY`。环境变量也接受用字面反斜杠加 n 表示的换行。私钥文件应存放在源码目录外，权限仅授予 Hub 运行账号。如果现有实例曾信任旧版开发公钥，应在上线前更换密钥并重新建立执行设备的信任关系。

Linux 云执行配置见 [gVisor 部署](linux-sandbox-beta.md)。
