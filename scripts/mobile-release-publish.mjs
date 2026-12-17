// Upload is opt-in. A normal build, commit or push never publishes an APK.
import { spawnSync } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { androidManifest } from './app-release.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const channel = process.argv.includes('--release') ? 'stable' : 'preview'
const manifestFile = join(root, `dist/releases/android-${channel}.json`)
const manifest = JSON.parse(await readFile(manifestFile, 'utf8'))
const variant = channel === 'stable' ? 'release' : 'debug'
if (!/^\d+\.\d+\.\d+$/.test(manifest.version)) throw Error('Invalid manifest version')
const filename = `SynBeat-Android-${manifest.version}-${variant}.apk`
const apk = join(root, 'dist/releases', filename)
const metadata = JSON.parse(await readFile(apk.replace(/\.apk$/, '.json'), 'utf8'))
const repository = metadata.repository, tag = `android-v${manifest.version}-${channel}`, channelTag = `android-${channel}`
if (!/^[\w.-]+\/[\w.-]+$/.test(repository)) throw Error('Invalid release repository')
const expectedUrl = `https://github.com/${repository}/releases/download/${tag}/${filename}`
const expectedFeed = `https://github.com/${repository}/releases/download/${channelTag}/${channelTag}.json`
const checked = await androidManifest({ ...manifest, apk })
if (Object.entries(checked).some(([key, value]) => manifest[key] !== value) || manifest.url !== expectedUrl
    || metadata.feed !== expectedFeed || manifest.channel !== channel || metadata.channel !== channel
    || metadata.appId !== manifest.appId || metadata.versionCode !== manifest.versionCode || metadata.versionName !== manifest.version
    || metadata.sha256 !== checked.sha256 || !metadata.signatureVerified) throw Error('APK/manifest/feed mismatch. Rebuild for this GitHub repository before publishing.')
console.log(JSON.stringify({ repository, version: manifest.version, channel, apk, manifest: manifestFile, feed: expectedFeed, publish: process.argv.includes('--publish') }, null, 2))
if (!process.argv.includes('--publish')) {
  console.log('Prepared only. Use --publish to upload the version and advance the update channel after review.')
  process.exit(0)
}
function run(executable, args, allowMissing = false) {
  const result = spawnSync(executable, args, { cwd: root, encoding: 'utf8', windowsHide: true })
  if (result.status !== 0) {
    if (allowMissing && /\b404\b/.test(result.stderr || '')) return null
    throw Error(`${executable} failed: ${result.stderr || result.error?.message || result.status}`)
  }
  return result.stdout.trim()
}
if (metadata.sourceDirty || !/^[a-f0-9]{40}$/.test(metadata.sourceCommit || '')) throw Error('Build from a committed, clean checkout before publishing.')
if (run('git', ['rev-parse', 'HEAD']) !== metadata.sourceCommit || run('git', ['status', '--porcelain', '--untracked-files=no'])) throw Error('Source changed since the build. Commit/push and rebuild first.')
if (run('git', ['ls-files', '--others', '--exclude-standard', '--', 'apps/mobile', 'packages/team', 'packages/types', 'scripts', 'docs/releases'])) throw Error('Untracked build sources must be committed before publishing.')
run('gh', ['api', `repos/${repository}/commits/${metadata.sourceCommit}`, '--jq', '.sha'])
if (run('gh', ['api', `repos/${repository}`, '--jq', '.visibility']) !== 'public') throw Error('App updates need public release assets. Use a self-hosted HTTPS feed until the repository is public.')
const previous = run('gh', ['api', `repos/${repository}/releases/tags/${channelTag}`], true)
if (previous) {
  const asset = JSON.parse(previous).assets.find(item => item.name === `${channelTag}.json`)
  if (asset) {
    const current = JSON.parse(run('gh', ['api', `repos/${repository}/releases/assets/${asset.id}`, '-H', 'Accept: application/octet-stream']))
    if (current.versionCode >= manifest.versionCode) throw Error('The channel already has this or a newer versionCode. Increase the version before publishing.')
  }
}
const notes = resolve(root, `dist/releases/${tag}-notes.txt`)
await writeFile(notes, manifest.releaseNotes, 'utf8')
// Versioned APKs are immutable: gh fails if the tag/release already exists.
run('gh', ['release', 'create', tag, apk, manifestFile, '--repo', repository, '--target', metadata.sourceCommit, '--title', `SynBeat Android ${manifest.version} (${channel})`, '--notes-file', notes, '--draft', ...(channel === 'preview' ? ['--prerelease'] : [])])
run('gh', ['release', 'edit', tag, '--repo', repository, '--draft=false', '--latest=false'])
if (!previous) run('gh', ['release', 'create', channelTag, '--repo', repository, '--target', metadata.sourceCommit, '--title', `Android ${channel} update channel`, '--notes', 'Latest Android update metadata. Versioned releases contain the APKs and release notes.', '--prerelease', '--latest=false'])
// Advance the pointer only after the versioned APK is publicly downloadable.
run('gh', ['release', 'upload', channelTag, manifestFile, '--repo', repository, '--clobber'])
console.log(`Published ${tag}; update feed: ${expectedFeed}`)
