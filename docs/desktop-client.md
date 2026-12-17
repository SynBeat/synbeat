# Run the desktop client

English · [简体中文](zh-CN/desktop-client.md)

Desktop packages the Team UI with Electron. Sign in to the same Hub you use in a browser to access shared rooms, tasks and files. The desktop client manages private data and authorized execution on your computer. It includes SQLite for local storage and does not start a Hub.

## Start a development build

Install workspace dependencies first. The first command below downloads Electron if the package installation skipped it.

```sh
pnpm --filter @synbeat/desktop exec node node_modules/electron/install.js
pnpm desktop:build
SYNBEAT_DESKTOP_HUB_URL=http://127.0.0.1:8000 pnpm desktop:start
```

The default Hub is `http://127.0.0.1:8000`. Use HTTPS for remote servers. See [Windows setup](windows-desktop.md) for per-origin exceptions. Use `SYNBEAT_DESKTOP_DATA_DIR` to isolate test data in an unpackaged build.

## Data and connections

The renderer loads packaged resources from `synbeat://team/index.html`. The main process routes local operations to the device and collaboration requests to the selected Hub. It holds the Hub token in memory and forwards events to the UI. Local data is partitioned by Hub, organization and account. Restarting or reloading requires signing in again.

On sign-out, account changes or window shutdown, local execution stops and connections close. The next account must reauthorize its device access. See [Desktop updates](desktop-updates.md) to distribute a build.
