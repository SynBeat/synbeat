# Deploy a Linux sandbox with gVisor

English · [简体中文](zh-CN/linux-sandbox-beta.md)

Use a controlled test network with Docker, the `runsc` runtime and an XFS volume mounted with `prjquota` at `/srv/synbeat-test/workspaces`. The examples use Hub port 18080. Keep `SYNBEAT_HUB_PORT` and `SYNBEAT_GATEWAY_HUB_URL` consistent. Configure ingress TLS and access controls before exposing the Hub.

## Workspace quotas

Place `SYNBEAT_WORKSPACE_DIR` and `SYNBEAT_TASK_SPACE_DIR` on the quota volume. Install `deploy/synbeat-workspace-quota.py` as `/usr/local/libexec/synbeat-workspace-quota` owned by root with mode 0755. Install the ACL utilities and the root-owned wrapper `deploy/synbeat-workspace-quota-call` under `/usr/local/libexec`. Restrict passwordless sudo to the quota helper. Set `SYNBEAT_SANDBOX_WORKSPACE_QUOTA_COMMAND` to the wrapper's absolute path.

Run the following check on a dedicated test workspace as the Hub account. The sandbox needs numeric ownership 65532:65532 and the Hub needs an ACL. The helper derives the Hub UID from sudo or an explicit `--hub-uid`. Keep the project registry at `/var/lib/synbeat/workspace-quota-projects.json`.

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


stat -c '%u:%g %a %n' "$SMOKE" "$SMOKE/from-hub.txt"
getfacl -n "$SMOKE" "$SMOKE/from-hub.txt"

sudo docker run --rm --runtime=runsc --read-only --user 65532:65532 \
  --cap-drop ALL --security-opt no-new-privileges --network none \
  --mount "type=bind,src=$SMOKE,dst=/workspace" \
  --entrypoint /bin/sh "$SYNBEAT_RUNTIME_IMAGE" -c \
  'set -eu; printf "changed-by-runsc\n" >/workspace/from-hub.txt; printf "new\n" >/workspace/from-runsc.txt; rm /workspace/from-runsc.txt'


grep -Fx changed-by-runsc "$SMOKE/from-hub.txt"
printf 'hub-can-write\n' >"$SMOKE/after-run.txt"
rm -f "$SMOKE/after-run.txt"
```

Check that the Hub can still read and write after container exit. Do not grant world write access to bypass permission failures.

## Gateway certificate

The gateway certificate must cover `model-gateway.internal`. Keep the CA private key out of the container.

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

## Gateway container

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

Set `SYNBEAT_HUB_HOST=0.0.0.0` only on a protected network reachable from the Docker bridge. Use `SYNBEAT_SANDBOX_GATEWAY_CONTAINER=synbeat-model-gateway`, `SYNBEAT_MODEL_GATEWAY_URL=https://model-gateway.internal:8443/api/internal/model-gateway` and `SYNBEAT_MODEL_GATEWAY_CA_CERT=/srv/synbeat-test/secrets/gateway-ca.crt`. Provider credentials stay with the Hub. See [outbound access](cloud-network-egress.md) before enabling public networking.

## Build the runtime image

```bash
sudo docker build -f deploy/runtime-executor.Dockerfile -t synbeat-runtime:beta .
sudo docker run --rm --network none --read-only --user 65532:65532 \
  --entrypoint python synbeat-runtime:beta -c \
  'import numpy, pandas, matplotlib, openpyxl, pypdf, docx, pptx, PIL; matplotlib.use("Agg"); import matplotlib.pyplot as plt; plt.plot([1, 2]); print("Python packages OK")'
```

The build needs compatible Python 3.11 Linux wheels from a reachable package index. Pin the verified image digest in `SYNBEAT_RUNTIME_IMAGE` and restart the Hub to replace warm sandboxes.

## Preview Team locally

```bash
pnpm --filter @synbeat/team build
SYNBEAT_HUB_PROXY_TARGET=http://127.0.0.1:18080 \
  pnpm --filter @synbeat/team preview --host 127.0.0.1 --port 18081
```

Open `http://127.0.0.1:18081` and verify `/api/hub/health` through the proxy. For ongoing service, deploy the static build behind a reverse proxy.
