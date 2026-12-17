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

## 执行授权签名

使用独立的 Ed25519 密钥为每个部署签名。云执行需要显式配置私钥，向执行器下发公钥。开发者调试需要签名的功能时也应生成独立密钥。

```sh
openssl genpkey -algorithm ED25519 -out run-grant-private.pem
openssl pkey -in run-grant-private.pem -pubout -out run-grant-public.pem
```

将私钥内容以 PEM 格式通过密钥管理系统注入 `SYNBEAT_RUN_GRANT_PRIVATE_KEY`，验证方使用 `SYNBEAT_RUN_GRANT_PUBLIC_KEY`。环境变量也接受用字面反斜杠加 n 表示的换行。私钥文件应存放在源码目录外，权限仅授予 Hub 运行账号。如果现有实例曾信任旧版开发公钥，应在上线前更换密钥并重新建立执行设备的信任关系。

Linux 云执行配置见 [gVisor 部署](linux-sandbox-beta.md)。
