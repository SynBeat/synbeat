# SynBeat for Windows

English · [简体中文](zh-CN/windows-desktop.md)

Build on Windows x64 after installing workspace dependencies.

```powershell
pnpm desktop:package
& '.\dist\desktop\SynBeat Windows x64\SynBeat.exe'
```

Keep the entire portable directory together. The build verifies the downloaded Node runtime and copies its dependencies without directory junctions. The app checks runtime files in the background. You can sign in immediately, but the first local task may wait several minutes for verification. A failed check blocks local execution.

Update the Hub before enabling Windows group execution so it recognizes Windows device capabilities. The Windows preview is unsigned. See [Desktop releases](desktop-updates.md) for the NSIS installer.

## Connect to your Hub

The default is `http://127.0.0.1:8000`. Select a server on the sign-in page or provide it at launch.

```powershell
$env:SYNBEAT_DESKTOP_HUB_URL = 'https://your-team-hub.example'
& '.\dist\desktop\SynBeat Windows x64\SynBeat.exe'
```

Use HTTPS where possible. If you need remote HTTP, the device owner must explicitly allow each origin in `packages/desktop/trusted-hubs.json` before packaging or edit `resources/app/trusted-hubs.json` and restart.

```json
{"version":1,"httpOrigins":["http://hub.example:18080"]}
```

Entries match scheme, hostname and port exactly. Wildcards, networks, paths and credentials are rejected. You must still select the server when signing in. HTTP does not encrypt traffic.

System proxy and PAC settings apply by default. Localhost, private networks and Tailscale normally connect directly. Environment settings can override proxy selection. To test with separate local data, launch with `--user-data-dir=<absolute path>`.
