import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'

export function httpsUrl(value) {
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw Error('Release URLs must use HTTPS without credentials or fragments')
  return url.href
}
export function androidVersion(pkg) {
  const versionCode = pkg.synbeat?.androidVersionCode
  if (!/^\d+\.\d+\.\d+$/.test(pkg.version) || !Number.isSafeInteger(versionCode) || versionCode < 1 || versionCode > 2100000000) throw Error('Invalid Android version/versionCode in apps/mobile/package.json')
  return { version: pkg.version, versionCode }
}
export async function androidManifest({ apk, appId, version, versionCode, channel, url, releaseNotes = '', minSdk = 24 }) {
  androidVersion({ version, synbeat: { androidVersionCode: versionCode } })
  if (!['preview', 'stable'].includes(channel) || !appId || releaseNotes.length > 20000 || minSdk < 24) throw Error('Invalid Android release metadata')
  const bytes = await readFile(apk)
  if (!bytes.length || bytes.length > 256 * 1024 * 1024) throw Error('APK size is out of range')
  return { schemaVersion: 1, platform: 'android', appId, channel, version, versionCode, minSdk, url: httpsUrl(url), size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), releaseNotes }
}
