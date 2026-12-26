import { build } from 'esbuild'
import { cp, mkdir, rm } from 'node:fs/promises'
const linux = process.argv.includes('--linux')
const output = linux ? '../../dist/linux-client' : 'dist'
await mkdir(output, { recursive: true })
// The POSIX storage helper shares a module with a Windows-only import.meta.url reference.
const linuxBundle = linux ? {
  define: { 'import.meta.url': 'bundleUrl' },
  banner: { js: "const bundleUrl = require('node:url').pathToFileURL(__filename).href;" },
} : {}
const main = await build({ ...linuxBundle, entryPoints: [linux ? 'src/linuxMain.ts' : 'src/main.ts'], outfile: `${output}/main.cjs`, bundle: true, metafile: true, platform: 'node', format: 'cjs', target: 'node22', external: linux ? ['electron', 'bufferutil', 'utf-8-validate'] : ['electron', 'ws', '@synbeat/local-runtime', '@synbeat/local-workspace'] })
const nativeHarness = /(?:^|\/)harness\/(?:src|dist)\/(?:native-codex|runtime-event-queue|drivers\/codex-client|drivers\/codex-runtime|drivers\/native-path)\.[jt]s$/
if (Object.keys(main.metafile.inputs).some(path => /(?:^|\/)(?:api|core|harness)\/(?:src|dist)\//.test(path) && !nativeHarness.test(path))) throw new Error('Desktop may only bundle the narrow native Codex adapter, never the Hub or managed harness registry.')
await build({ entryPoints: ['src/preload.ts'], outfile: `${output}/preload.cjs`, bundle: true, platform: 'node', format: 'cjs', target: 'node22', external: ['electron'] })
if (!linux) await build({ entryPoints: ['src/runtimeBundle.ts'], outfile: 'dist/runtimeBundle.js', bundle: true, platform: 'node', format: 'esm', target: 'node22' })
// Vite content-hashes chunk names; clear the previous copy so stale chunks never accumulate.
await rm(`${output}/team`, { recursive: true, force: true })
await cp('../team/dist', `${output}/team`, { recursive: true })
