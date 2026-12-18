# Set up or upgrade PostgreSQL

English · [简体中文](zh-CN/postgresql-migration.md)

Use a dedicated database and schema owned by a migration account. Create four separate runtime roles with LOGIN and database connection privileges. They must have no superuser, database creation, role creation or row security bypass privileges.

## First installation and upgrades

Use PostgreSQL 18. On a fresh database, one command creates the current tables, indexes, functions, and access policies. The first version is `1 initial_schema`. Run the same command after upgrades. It checks the recorded checksums and applies only pending versions.

Migration 2 revokes `USAGE` on the `public` schema from `PUBLIC`. The migration command grants schema access explicitly to the configured runtime roles.

Before upgrading, back up the database and Hub files and test the restore in isolation. Install the locked dependencies. Set `SYNBEAT_PG_MIGRATION_URL` to the migration account connection string and map the following variables to the roles you created.

| Environment variable | Example role |
| --- | --- |
| `SYNBEAT_PG_IDENTITY_ROLE` | `synbeat_identity` |
| `SYNBEAT_PG_RUNTIME_ROLE` | `synbeat_runtime` |
| `SYNBEAT_PG_MODEL_ROLE` | `synbeat_model` |
| `SYNBEAT_PG_EXECUTION_MAINTENANCE_ROLE` | `synbeat_maintenance` |

Run the following from the repository root to initialize the database and grant application privileges.

```sh
pnpm postgres:migrate
```

An empty `appliedVersions` list means the schema is current. Check for `rolesConfigured: 4` before starting the Hub. Remove migration credentials from the service environment. Configure the [Hub](hub-deployment.md) with the four runtime connections.

## Verify startup

The Hub validates migration versions and checksums at startup. Check that `GET /api/hub/health` returns `postgres` for `storage`. The `executionReady` field indicates whether this instance can run cloud tasks.

Run `pnpm test:team:startup` for a startup check or `pnpm test:postgres` for the integration suite. Use an isolated test database.
