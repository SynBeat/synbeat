import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
function run(args) {
  const result = spawnSync(process.execPath, args, { stdio: 'inherit', cwd: fileURLToPath(new URL('..', import.meta.url)), windowsHide: true })
  if (result.status !== 0) process.exit(result.status || 1)
}
run([require.resolve('typescript/bin/tsc'), ...(process.platform === 'win32' ? ['-p', 'tsconfig.windows.json'] : [])])
if (process.platform !== 'win32') {
  run(['scripts/compile-native-plugins.mjs'])
}
