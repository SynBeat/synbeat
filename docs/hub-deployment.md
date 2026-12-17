# Deploy the SynBeat Hub

English · [简体中文](zh-CN/hub-deployment.md)

1. From the repository root run `pnpm install --frozen-lockfile` and `pnpm build:team` with the pinned Node.js and pnpm versions.
2. [Prepare PostgreSQL](postgresql-migration.md) and apply the migrations.
3. Copy the [Hub environment template](../deploy/hub-postgres.env.example) outside the repository. Set all four runtime connection strings and generate a random, persistent `HUB_SECRET_KEY`.
4. Generate a model credential key with `openssl rand -base64 32`. Store it under the active ID in `SYNBEAT_MODEL_CREDENTIAL_KEYS`. Keep older keys until you can decrypt all existing records with the new key.
5. Create data and workspace directories owned by the Hub account. To serve Team and the API together, set `SYNBEAT_TEAM_STATIC_ROOT` to the absolute path of `packages/team/dist`.

Start the server from the repository root. Run the health check in another terminal.

```sh
node --env-file=/srv/synbeat/hub.env packages/api/dist/index.js
curl -fsS http://127.0.0.1:8000/api/hub/health
```

For HTTPS, configure `SYNBEAT_HUB_PUBLIC_URL` with the external URL and adapt the [Nginx example](../deploy/nginx/synbeat-team.conf.example). Continue with [First run](team-first-run.md).

## Sign execution grants

Cloud execution requires a dedicated Ed25519 key pair per deployment. Generate it outside the repository, including for development.

```sh
openssl genpkey -algorithm ED25519 -out run-grant-private.pem
openssl pkey -in run-grant-private.pem -pubout -out run-grant-public.pem
```

Restrict private-key access to the Hub service account. Inject the PEM through your secret manager as `SYNBEAT_RUN_GRANT_PRIVATE_KEY`. Give verifiers only `SYNBEAT_RUN_GRANT_PUBLIC_KEY`. Literal `\n` sequences are supported. Replace legacy development keys and re-establish device trust before going live.

See [Linux sandbox setup](linux-sandbox-beta.md) for cloud execution.
