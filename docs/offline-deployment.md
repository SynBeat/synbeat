# Deploy on a private network

English · [简体中文](zh-CN/offline-deployment.md)

Build on a connected machine with the pinned toolchain. An isolated deployment needs a reachable internal model service, local runtime dependencies and a way to inject credentials.

```bash
cd /path/to/SynBeat
pnpm install --frozen-lockfile
pnpm build:team
```

Transfer the compiled packages and locked dependencies together. Preserve the pnpm directory layout and workspace links. Include the Hub, gateway, Pi and DSH runtimes and their adapters. Keep `patches/` during installation so pnpm applies the DSH file permission fix. The Team site is in `packages/team/dist`. Configure `SYNBEAT_DSH_BIN` and `SYNBEAT_DSH_HOME` for the target environment.

## Check the final image

```bash
pnpm offline:check
```

This checks the compiled Harness entry, ACP module resolution and an explicitly configured DSH binary. Warnings may indicate missing credentials or a missing DSH home. Test actual model connectivity separately.

Inject secrets at runtime. Keep PostgreSQL, blob storage and DSH home on protected persistent volumes. Record versions and checksums for offline bundles. Verify Pi and DSH chat and tool calls, task results, cancellation, retries, session recovery, catalog revocation and isolation between organizations and workspaces before rollout.
