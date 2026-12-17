# Linux gVisor Beta 部署

[English](../linux-sandbox-beta.md) · 简体中文

本文以 `/srv/synbeat-test`、Docker `runsc` 和 18080 端口的 Hub 为例；端口被占用时可以换成空闲端口，但 `SYNBEAT_HUB_PORT` 与网关容器的 `SYNBEAT_GATEWAY_HUB_URL` 必须同步修改。先验证运行时与 XFS 项目配额。服务只供受控内网试用；启用公网访问前应配置入口 TLS 和访问控制。

## 磁盘配额

XFS 镜像 `/srv/synbeat-test/workspaces.xfs` 挂载到 `/srv/synbeat-test/workspaces`，挂载选项含 `prjquota`。`SYNBEAT_WORKSPACE_DIR` 和 `SYNBEAT_TASK_SPACE_DIR` 分别指向挂载内的 `workspace`、`task-spaces` 目录。

把 `deploy/synbeat-workspace-quota.py` 以 `root:root`、0755 安装为 `/usr/local/libexec/synbeat-workspace-quota`；配额助手不能使用 `-g 65532`，文档后面的 `root:65532` 仅用于模型网关私钥目录，与工作区授权无关。辅助程序还需要系统提供 `setfacl`（Ubuntu 的 `acl` 软件包）。普通账号运行 Hub 时，root 拥有的 `/usr/local/libexec/synbeat-workspace-quota-call` 使用 `sudo -n` 调用执行器；sudoers 只放行真实执行器，不放行 shell、Python 解释器或其他命令。配置 `SYNBEAT_SANDBOX_WORKSPACE_QUOTA_COMMAND=/usr/local/libexec/synbeat-workspace-quota-call`。

runsc 的 bind mount/gofer 路径不能依赖宿主机 POSIX ACL 给沙箱授权。因此执行器会在每次 Run 前把工作区内的真实目录和文件统一归属为 `65532:65532`，让沙箱通过 owner mode bits 读写；POSIX ACL 只反向授予宿主机 Hub 用户访问权。执行器通过 `sudo` 提供的 `SUDO_UID` 取得并持久化 Hub UID，旧版 project-ID 登记表会在首次调用时自动迁移。直接从 root shell 调用时没有 `SUDO_UID`，必须额外传入 `--hub-uid <Hub UID>`。不要用 `chmod 777` 代替该模型。

权限归一化会拒绝跨文件系统挂载、特殊文件，以及在工作区外仍有链接的硬链接，且不会跟随符号链接。这些检查防止受信 root 执行器被不可信工作区内容引导去修改边界之外的 inode。`ensure` 必须是启动容器前最后一次宿主机工作区变更；Hub 在 Run 期间不得向该目录并发创建文件，后续 Run 的 `ensure` 会接管 Hub 在两次 Run 之间新建的文件。

安装更新后的版本并做真实 runsc 写入验收：

```bash
python3 -m unittest discover -s deploy/tests -p 'test_*.py'

sudo install -o root -g root -m 0755 \
  deploy/synbeat-workspace-quota.py /usr/local/libexec/synbeat-workspace-quota
sudo install -o root -g root -m 0755 \
  deploy/synbeat-workspace-quota-call /usr/local/libexec/synbeat-workspace-quota-call

SMOKE=/srv/synbeat-test/workspaces/task-spaces/quota-gvisor-smoke
install -d -m 0750 "$SMOKE"
printf 'before\n' >"$SMOKE/from-hub.txt"
/usr/local/libexec/synbeat-workspace-quota-call ensure \
  --path "$SMOKE" --limit-mb 8 --run-id quota-helper-smoke

# 根目录和已有文件都应显示数值属主 65532:65532；Hub ACL 仍应存在。
stat -c '%u:%g %a %n' "$SMOKE" "$SMOKE/from-hub.txt"
getfacl -n "$SMOKE" "$SMOKE/from-hub.txt"

sudo docker run --rm --runtime=runsc --read-only --user 65532:65532 \
  --cap-drop ALL --security-opt no-new-privileges --network none \
  --mount "type=bind,src=$SMOKE,dst=/workspace" \
  --entrypoint /bin/sh "$SYNBEAT_RUNTIME_IMAGE" -c \
  'set -eu; printf "changed-by-runsc\n" >/workspace/from-hub.txt; printf "new\n" >/workspace/from-runsc.txt; rm /workspace/from-runsc.txt'

# 容器退出后 Hub 用户必须仍可读写。
grep -Fx changed-by-runsc "$SMOKE/from-hub.txt"
printf 'hub-can-write\n' >"$SMOKE/after-run.txt"
rm -f "$SMOKE/after-run.txt"
```

验收输出应包含 `hard_limit_mib=8 hub_uid=<Hub UID> sandbox_uid=65532`。已有 Workspace 无需批量 `chmod` 或 `chown`；它们下次启动 Run 时会由新版执行器安全迁移。若登记表已被错误账号固定，执行器会失败关闭并报告 UID 冲突，需要管理员核对 `/var/lib/synbeat/workspace-quota-projects.json`，不能直接放宽权限绕过。

## 内部模型网关证书

Hub 的 `/api/internal/model-gateway` 会验证 RunGrant 并保存真实模型密钥。独立的 `synbeat-model-gateway` 容器只把这一条路由代理到 Hub，沙箱通过每次 Run 独有的 Docker 内部网络连接该容器。证书必须包含 `model-gateway.internal` 的 DNS SAN。

在 Linux 上创建本机 CA 与服务器证书：

```bash
sudo install -d -o root -g 65532 -m 0750 /srv/synbeat-test/secrets
sudo openssl genpkey -algorithm Ed25519 -out /srv/synbeat-test/secrets/gateway-ca.key
sudo openssl req -new -x509 -key /srv/synbeat-test/secrets/gateway-ca.key \
  -out /srv/synbeat-test/secrets/gateway-ca.crt -days 365 \
  -subj '/CN=SynBeat Local Gateway CA' \
  -addext 'basicConstraints=critical,CA:TRUE' \
  -addext 'keyUsage=critical,keyCertSign,cRLSign'
sudo openssl genpkey -algorithm Ed25519 -out /srv/synbeat-test/secrets/gateway-server.key
sudo openssl req -new -key /srv/synbeat-test/secrets/gateway-server.key \
  -out /srv/synbeat-test/secrets/gateway-server.csr -subj '/CN=model-gateway.internal'
printf '%s\n' 'basicConstraints=critical,CA:FALSE' \
  'keyUsage=critical,digitalSignature' 'extendedKeyUsage=serverAuth' \
  'subjectAltName=DNS:model-gateway.internal' |
  sudo tee /srv/synbeat-test/secrets/gateway-server.ext >/dev/null
sudo openssl x509 -req -in /srv/synbeat-test/secrets/gateway-server.csr \
  -CA /srv/synbeat-test/secrets/gateway-ca.crt \
  -CAkey /srv/synbeat-test/secrets/gateway-ca.key -CAcreateserial \
  -out /srv/synbeat-test/secrets/gateway-server.crt -days 365 \
  -extfile /srv/synbeat-test/secrets/gateway-server.ext
sudo chown root:65532 /srv/synbeat-test/secrets/gateway-server.key
sudo chmod 0600 /srv/synbeat-test/secrets/gateway-ca.key
sudo chmod 0640 /srv/synbeat-test/secrets/gateway-server.key
sudo chmod 0644 /srv/synbeat-test/secrets/gateway-ca.crt /srv/synbeat-test/secrets/gateway-server.crt
sudo openssl verify -CAfile /srv/synbeat-test/secrets/gateway-ca.crt /srv/synbeat-test/secrets/gateway-server.crt
```

## 网关容器

默认模型通道保持原配置。若要启用三档权限下的公网工具出口，须同时升级网关、Runtime 镜像和 Hub，并在两端显式开启 `SYNBEAT_SANDBOX_PUBLIC_NETWORK`；不要只给沙箱改接普通 bridge。步骤及待完成的真实容器验收见 [云端公网出口](cloud-network-egress.md#部署顺序)。


在更新后的源码根目录，已有 `node:22-bookworm-slim` 基础镜像时无需拉取：

```bash
sudo docker build --pull=false -f deploy/model-gateway.Dockerfile -t synbeat-model-gateway:beta .
sudo docker run -d --name synbeat-model-gateway --restart unless-stopped \
  --network bridge --add-host host.docker.internal:host-gateway \
  --read-only --user 65532:65532 --cap-drop ALL \
  --security-opt no-new-privileges --pids-limit 64 --memory 256m --cpus 1 \
  --mount type=bind,src=/srv/synbeat-test/secrets/gateway-server.crt,dst=/run/synbeat/tls.crt,readonly \
  --mount type=bind,src=/srv/synbeat-test/secrets/gateway-server.key,dst=/run/synbeat/tls.key,readonly \
  -e SYNBEAT_GATEWAY_HUB_URL=http://host.docker.internal:18080 \
  synbeat-model-gateway:beta
```

Hub 需监听可从 Docker bridge 访问的地址，例如 `SYNBEAT_HUB_HOST=0.0.0.0`、`SYNBEAT_HUB_PORT=18080`。网关容器不发布端口；Provider 会把它接入每个 Run 的独立内部网络。生产配置使用 `SYNBEAT_SANDBOX_GATEWAY_CONTAINER=synbeat-model-gateway`、`SYNBEAT_MODEL_GATEWAY_URL=https://model-gateway.internal:8443/api/internal/model-gateway`、`SYNBEAT_MODEL_GATEWAY_CA_CERT=/srv/synbeat-test/secrets/gateway-ca.crt`。Node 沙箱通过只读挂载的 CA 验证 TLS，真实模型 API Key 仍只保存在 Hub。

先验证证书、容器状态和 Hub 健康接口，再进行带真实模型的 Run。未建立有效 RunGrant 时，访问网关的模型路由应返回 401；这表示网络可达而鉴权保持生效。


## Runtime Python 依赖

Runtime 镜像构建时会把 `deploy/runtime-python-requirements.txt` 安装到 `/opt/synbeat/python`，并将该环境放在 `PATH` 前面。沙箱中的 `python`、`python3`、`pip` 都会使用它；运行中的沙箱不需要访问 PyPI。更新代码后，在 Linux 的源码根目录构建并检查：

```bash
sudo docker build -f deploy/runtime-executor.Dockerfile -t synbeat-runtime:beta .
sudo docker run --rm --network none --read-only --user 65532:65532 \
  --entrypoint python synbeat-runtime:beta -c \
  'import numpy, pandas, matplotlib, openpyxl, pypdf, docx, pptx, PIL; matplotlib.use("Agg"); import matplotlib.pyplot as plt; plt.plot([1, 2]); print("Python packages OK")'
```

构建机需要能访问 Python 包源，或预先配置内部镜像源；`--only-binary=:all:` 会在缺少兼容 Python 3.11/Linux wheel 时直接失败，避免构建时编译源码。验收后按固定 digest 部署新镜像，更新 `SYNBEAT_RUNTIME_IMAGE` 并重启 Hub，让旧的热沙箱退出。

## Linux 上的 Team 界面

`packages/team/vite.config.ts` 的预览服务把 `/api`（含 WebSocket）代理到 `SYNBEAT_HUB_PROXY_TARGET`。在 Linux 构建并运行 Team 界面；Hub 数据、模型凭据和 Agent 沙箱都在 Linux。

```bash
pnpm --filter @synbeat/team build
SYNBEAT_HUB_PROXY_TARGET=http://127.0.0.1:18080 \
  pnpm --filter @synbeat/team preview --host 127.0.0.1 --port 18081
```

在 Linux 本机浏览器访问 `http://127.0.0.1:18081`；用 `curl http://127.0.0.1:18081/api/hub/health` 可检查代理。预览服务适合本机 Beta 验收，长期运行可改为 systemd + Nginx/静态资源服务。
