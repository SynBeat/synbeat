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

## Upgrade the Hub and connect desktop tools

Back up the database and Hub files before upgrading. Follow the [PostgreSQL upgrade instructions](postgresql-migration.md) and run `pnpm postgres:migrate` before starting the new Hub. Keep `SYNBEAT_PG_RUNTIME_ROLE` and `SYNBEAT_PG_EXECUTION_MAINTENANCE_ROLE` set to your deployment’s roles so the migration grants them access to the new functions. Upgrade the Hub before the desktop clients.

For 0.1.4, confirm that the database has reached migration v11. Upgrading from 0.1.3 applies migrations v4 through v11 in order. The activity list excludes archived workspaces and deleted rooms. Once the desktop confirms that a native process has stopped, only the affected chat waits for review, even if you switch folders. Without that confirmation, the agent and folder remain busy.

Wait for running tasks to finish before restarting the Hub. Update the Hub and web client first, then the desktop and Android apps. With all clients updated, large chats stream in parts and tool details load on demand. Allow request bodies of at least 12 MiB on the desktop relay response endpoint for older clients. Keep normal limits on other endpoints.

Phones and computers connect to the same Hub over HTTPS. They can be on different networks. The relay holds pending requests in memory, so route both devices to the same Hub process. A single API instance is the simplest setup. Per-client session affinity alone does not guarantee this.

Allow WebSocket upgrades through every proxy, disable response buffering for streams, and set the upstream read timeout to at least 60 seconds. Desktop clients fall back to HTTP polling if the socket closes. Set `SYNBEAT_NODE_WEBSOCKET=false` to force polling during troubleshooting. Each Hub process also uses one dedicated PostgreSQL connection for event notifications. Set `SYNBEAT_EVENT_NOTIFY=false` to publish events on a timer instead.

## Sign execution grants

Cloud execution requires a dedicated Ed25519 key pair per deployment. Generate it outside the repository, including for development.

```sh
openssl genpkey -algorithm ED25519 -out run-grant-private.pem
openssl pkey -in run-grant-private.pem -pubout -out run-grant-public.pem
```

Restrict private-key access to the Hub service account. Inject the PEM through your secret manager as `SYNBEAT_RUN_GRANT_PRIVATE_KEY`. Give verifiers only `SYNBEAT_RUN_GRANT_PUBLIC_KEY`. Literal `\n` sequences are supported. Replace legacy development keys and re-establish device trust before going live.

See [Linux sandbox setup](linux-sandbox-beta.md) for cloud execution.
