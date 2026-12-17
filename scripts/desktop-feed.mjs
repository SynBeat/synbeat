import { verifyEnvelope } from '../packages/desktop/src/releaseSignature.ts'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { version, releaseBase } from './desktop-version.mjs'
import { selectUpdate, newer } from '../packages/desktop/src/releaseFeed.ts'

const dir = 'dist/releases'
const channel = 'preview'
const tag = 'desktop-v' + version + '-' + channel
if (process.argv[2] !== tag) throw Error('Expected ' + tag)
const notes = await readFile('docs/releases/desktop-' + version + '.md', 'utf8')
if (!notes.trim()) throw Error('Missing release notes')
const manifest = { schemaVersion: 1, channel, version, notes, assets: {} }
const sums = []
for (const [target, name] of Object.entries({
  'win32-x64-setup': 'SynBeat-' + version + '-win-x64-setup.exe',
    'win32-x64': 'SynBeat-' + version + '-win-x64.zip',
  'darwin-arm64': 'SynBeat-' + version + '-mac-arm64.zip',
  'linux-x64': 'synbeat_' + version + '_amd64.deb',
  'linux-arm64': 'synbeat_' + version + '_arm64.deb',
})) {
  let size = 0
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(join(dir, name))) {
    size += chunk.length
    hash.update(chunk)
  }
  const sha256 = hash.digest('hex')
  manifest.assets[target] = { name, size, sha256 }
  if (!selectUpdate(manifest, releaseBase, channel, '0.0.0', target)) throw Error('Invalid update')
  sums.push(sha256 + '  ' + name)
}
if (process.argv[3]) {
  const previous = verifyEnvelope(JSON.parse(await readFile(process.argv[3], 'utf8')))
  if (previous.channel !== channel || !newer(version, previous.version)) throw Error('Refusing stale release')
}
await writeFile(join(dir, 'SHA256SUMS'), sums.join('\n') + '\n')
await writeFile(join(dir, 'desktop-preview.json'), JSON.stringify(manifest, null, 2) + '\n')
