import {build} from 'esbuild'
import {fileURLToPath} from 'node:url'
// OpenCode embeds Bun. A standalone plugin avoids a second package resolver
// traversing the desktop's relocated dependency graph (including spaces in paths).
await build({
  entryPoints:[...['native','remote','delegation'].map(name=>fileURLToPath(new URL(`../src/drivers/opencode-${name}-plugin.ts`,import.meta.url))),...['opencode-followup-tool','opencode-room-tools'].map(name=>fileURLToPath(new URL(`../src/drivers/${name}.ts`,import.meta.url)))],
  outdir:fileURLToPath(new URL('../dist/drivers',import.meta.url)),
  bundle:true,platform:'node',format:'esm',target:'node22',
})
