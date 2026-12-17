import { spawnSync } from 'node:child_process'
import { mkdir, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { version, releaseBase } from './desktop-version.mjs'

if (process.platform !== 'win32') throw Error('Build on Windows x64')
const source = resolve(process.argv[2] || 'dist/desktop/SynBeat Windows x64')
const pkg = JSON.parse(await readFile(join(source, 'resources/app/package.json'), 'utf8'))
if (pkg.version !== version || pkg.releaseBase !== releaseBase) throw Error('Rebuild Windows package first')
const compiler = process.env.MAKENSIS || join(process.env['ProgramFiles(x86)'], 'NSIS/makensis.exe')
await mkdir('dist/releases', { recursive: true })
const result = spawnSync(compiler, ['/V2', '/DVERSION=' + version, '/DSOURCE=' + source,
  '/DOUTPUT=' + resolve('dist/releases/SynBeat-' + version + '-win-x64-setup.exe'),
  resolve('scripts/windows-installer.nsi')], { stdio: 'inherit', windowsHide: true })
if (result.status !== 0) throw result.error || Error('NSIS compilation failed')
