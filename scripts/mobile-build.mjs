import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { dirname, join, relative, resolve, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const team = join(root, 'packages/team'), mobile = join(root, 'apps/mobile'), output = resolve(mobile, 'www')
const part = relative(root, output)
if (isAbsolute(part) || part.startsWith('..') || output !== resolve(root, 'apps/mobile/www')) throw Error('Invalid mobile output directory')
const require = createRequire(join(team, 'package.json'))
function run(script, args) {
  const result = spawnSync(process.execPath, [script, ...args], { cwd: team, stdio: 'inherit', windowsHide: true, env: process.env })
  if (result.status !== 0) throw Error(`Mobile web build failed: ${script}`)
}
run(join(dirname(require.resolve('typescript/package.json')), 'bin/tsc'), ['-b', '--pretty', 'false'])
run(join(dirname(require.resolve('vite/package.json')), 'bin/vite.js'), ['build', '--outDir', output, '--emptyOutDir'])
const config = JSON.parse(await readFile(join(mobile, 'capacitor.config.json'), 'utf8'))
if (config.server?.url || config.server?.allowNavigation?.length || config.server?.cleartext || config.android?.allowMixedContent) throw Error('Packaged mobile app must use embedded assets and HTTPS Hub connections')
await mkdir(join(output, 'assets'), { recursive: true })
const pkg = JSON.parse(await readFile(join(mobile, 'package.json'), 'utf8'))
await writeFile(join(output, 'mobile-build.json'), JSON.stringify({ version: 1, appId: process.argv.includes('--release') ? pkg.synbeat.releaseAppId : config.appId, appVersion: pkg.version, versionCode: pkg.synbeat.androidVersionCode, builtAt: new Date().toISOString(), embedded: true }, null, 2))
console.log(JSON.stringify({ output, appId: process.argv.includes('--release') ? pkg.synbeat.releaseAppId : config.appId, embedded: true }))
