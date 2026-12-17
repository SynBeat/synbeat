# SynBeat

English · [简体中文](README.zh-CN.md)

SynBeat is a self-hosted workspace where people and AI agents work together. Assign tasks in a conversation, review tool requests, and follow a task from the first draft to the final files.

[Website](https://synbeat.app) · [Open Team](https://team.synbeat.app) · [Downloads](https://github.com/SynBeat/synbeat/releases)

## Run your own Hub

Use the Node.js version in `.node-version` and the pnpm version in `package.json`. You will also need PostgreSQL.

```sh
pnpm install --frozen-lockfile
pnpm build:team
```

1. [Create the database roles and run migrations](docs/postgresql-migration.md).
2. [Configure and start the Hub](docs/hub-deployment.md).
3. [Register the first user and invite a teammate](docs/team-first-run.md).

## Choose a client

The browser, [desktop app](docs/desktop-client.md) and [mobile client](docs/team-mobile.md) connect to the same Hub. See the [Windows guide](docs/windows-desktop.md) for packaging and connection settings.

## Deployment and releases

- [Linux sandbox with gVisor](docs/linux-sandbox-beta.md) · [Outbound network access](docs/cloud-network-egress.md) · [Offline deployment](docs/offline-deployment.md)
- [Desktop releases](docs/desktop-updates.md) · [Android signing and updates](docs/android-updates.md)

## Contribute

Read the [contribution guide](CONTRIBUTING.md) before opening a pull request. Please [report security issues privately](SECURITY.md).

SynBeat's own code is licensed under [Apache 2.0](LICENSE). Third-party components and assets retain their respective licenses. See also [avatar credits](packages/team/AVATAR_ASSETS.md).
