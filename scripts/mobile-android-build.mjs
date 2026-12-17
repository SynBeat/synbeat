import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile, copyFile, rm } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { androidManifest, androidVersion, httpsUrl } from './app-release.mjs'

const root = fileURLToPath(new URL('..', import.meta.url)), mobile = join(root, 'apps/mobile'), android = join(mobile, 'android')
const projectTools = join(root, 'dist/mobile-tools')
const pkg = JSON.parse(await readFile(join(mobile, 'package.json'), 'utf8'))
const { version, versionCode } = androidVersion(pkg)
const release = process.argv.includes('--release'), channel = release ? 'stable' : 'preview', variant = release ? 'release' : 'debug'
const appConfig = JSON.parse(await readFile(join(mobile, 'capacitor.config.json'), 'utf8'))
const appId = release ? pkg.synbeat.releaseAppId : appConfig.appId
const repository = process.env.SYNBEAT_RELEASE_REPOSITORY ?? 'SynBeat/synbeat'
if (repository && !/^[\w.-]+\/[\w.-]+$/.test(repository)) throw Error('Invalid release repository')
const feedTemplate = process.env.SYNBEAT_APP_UPDATE_FEED_URL
  || (repository && `https://github.com/${repository}/releases/download/android-{channel}/android-{channel}.json`)
  || pkg.synbeat.updateFeedUrl || ''
const feed = feedTemplate ? httpsUrl(feedTemplate.replaceAll('{channel}', channel)) : ''
const urlOverride = process.env.SYNBEAT_ANDROID_APK_URL
if (Boolean(feed) !== Boolean(repository || urlOverride)) {
  throw Error('Configure a release repository, or set both the update feed and APK URL.')
}
if (release && !feed) throw Error('Release builds require an explicit update feed.')
if (release) for (const name of ['SYNBEAT_ANDROID_RELEASE_KEYSTORE', 'SYNBEAT_ANDROID_RELEASE_STORE_PASSWORD', 'SYNBEAT_ANDROID_RELEASE_KEY_ALIAS', 'SYNBEAT_ANDROID_RELEASE_KEY_PASSWORD']) {
  if (!process.env[name]) throw Error(`Release signing requires ${name}; no debug signing fallback is permitted`)
}
const config = JSON.parse(await readFile(join(projectTools, 'toolchain.json'), 'utf8').catch(() => '{}'))
const javaHome = process.env.JAVA_HOME || config.javaHome, sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || config.androidHome
if (!javaHome || !sdk) throw Error('Android toolchain is missing. See docs/team-mobile.md for setup.')
const gradleHome = process.env.GRADLE_USER_HOME || config.gradleUserHome || join(projectTools, 'gradle-home')
const androidUserHome = process.env.ANDROID_USER_HOME || config.androidUserHome || join(projectTools, 'android-user-home')
const keyStore = resolve(process.env.SYNBEAT_ANDROID_DEBUG_KEYSTORE || join(projectTools, 'debug.keystore'))
const env = { ...process.env, JAVA_HOME: javaHome, ANDROID_HOME: sdk, ANDROID_SDK_ROOT: sdk, ANDROID_USER_HOME: androidUserHome, GRADLE_USER_HOME: gradleHome, SYNBEAT_ANDROID_DEBUG_KEYSTORE: keyStore, SYNBEAT_APP_UPDATE_FEED_URL: feed }
for (const path of [gradleHome, androidUserHome, join(root, 'dist/releases')]) await mkdir(path, { recursive: true })
function run(executable, args, cwd = root, capture = false) {
  const bat = process.platform === 'win32' && /\.(bat|cmd)$/i.test(executable)
  const quote = value => /[\s"&|<>^]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value
  const result = spawnSync(bat ? process.env.ComSpec || 'cmd.exe' : executable, bat ? ['/d', '/s', '/c', [executable, ...args].map(quote).join(' ')] : args, { cwd, env, encoding: 'utf8', stdio: capture ? 'pipe' : 'inherit', windowsHide: true })
  if (result.status !== 0) throw Error(`Android build command failed: ${executable}\n${capture ? result.stderr : ''}`)
  return result.stdout || ''
}
if (!process.argv.includes('--skip-web')) run(process.execPath, [join(root, 'scripts/mobile-build.mjs'), ...(release ? ['--release'] : [])])
const webBuild = JSON.parse(await readFile(join(mobile, 'www/mobile-build.json'), 'utf8'))
if (webBuild.appId !== appId || webBuild.appVersion !== version || webBuild.versionCode !== versionCode) throw Error('Embedded web assets have a different app identity/version. Rebuild without --skip-web.')
const require = createRequire(join(mobile, 'package.json'))
run(process.execPath, [join(dirname(require.resolve('@capacitor/cli/package.json')), 'bin/capacitor'), 'sync', 'android'], mobile)
await writeFile(join(android, 'local.properties'), `sdk.dir=${sdk.replaceAll('\\', '/').replaceAll(':', '\\:')}\n`)
if (!release && !existsSync(keyStore)) run(join(javaHome, 'bin', process.platform === 'win32' ? 'keytool.exe' : 'keytool'), ['-genkeypair', '-keystore', keyStore, '-storepass', 'android', '-alias', 'androiddebugkey', '-keypass', 'android', '-keyalg', 'RSA', '-keysize', '2048', '-validity', '10000', '-dname', 'CN=Android Debug,O=Android,C=US', '-noprompt'])
run(join(android, process.platform === 'win32' ? 'gradlew.bat' : 'gradlew'), ['--no-daemon', '--console=plain', release ? ':app:assembleRelease' : ':app:assembleDebug', ...(process.argv.includes('--test') ? [':app:testDebugUnitTest', ':app:lintDebug'] : [])], android)
const filename = `SynBeat-Android-${version}-${variant}.apk`, apk = join(root, 'dist/releases', filename)
const built = JSON.parse(await readFile(join(android, `app/build/outputs/apk/${variant}/output-metadata.json`), 'utf8'))
if (built.applicationId !== appId || built.elements.length !== 1 || built.elements[0].versionCode !== versionCode || built.elements[0].versionName !== version) throw Error('Android package identity/version does not match the release configuration')
await copyFile(join(android, `app/build/outputs/apk/${variant}/app-${variant}.apk`), apk)
const signer = join(sdk, 'build-tools', config.buildTools || '36.0.0', process.platform === 'win32' ? 'apksigner.bat' : 'apksigner')
const verification = run(signer, ['verify', '--verbose', '--print-certs', apk], root, true)
const bytes = await readFile(apk)
const commit = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', windowsHide: true })
const dirty = spawnSync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: root, encoding: 'utf8', windowsHide: true })
const untracked = spawnSync('git', ['ls-files', '--others', '--exclude-standard', '--', 'apps/mobile', 'packages/team', 'packages/types', 'scripts', 'docs/releases'], { cwd: root, encoding: 'utf8', windowsHide: true })
const tag = `android-v${version}-${channel}`
const manifestPath = join(root, `dist/releases/android-${channel}.json`)
if (feed) {
  const url = urlOverride || `https://github.com/${repository}/releases/download/${tag}/${filename}`
  const notesFile = process.env.SYNBEAT_RELEASE_NOTES_FILE || join(root, `docs/releases/android-${version}.md`)
  const releaseNotes = notesFile ? await readFile(notesFile, 'utf8') : ''
  const manifest = await androidManifest({ apk, appId, version, versionCode, channel, url, releaseNotes, minSdk: built.minSdkVersionForDexing })
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
} else {
  await rm(manifestPath, { force: true })
}
await writeFile(apk.replace(/\.apk$/, '.json'), JSON.stringify({ apk, appId, versionName: version, versionCode, channel, feed, tag, repository, sourceCommit: commit.status === 0 ? commit.stdout.trim() : null, sourceDirty: dirty.status !== 0 || Boolean(dirty.stdout.trim()) || untracked.status !== 0 || Boolean(untracked.stdout.trim()), sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length, signatureVerified: true, verification }, null, 2))
console.log(JSON.stringify({ apk, bytes: bytes.length, signatureVerified: true }))
