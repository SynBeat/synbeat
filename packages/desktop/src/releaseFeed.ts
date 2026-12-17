import { createHash } from 'node:crypto'
import { mkdtemp, open, rm } from 'node:fs/promises'
import { join } from 'node:path'

export const interval = 6 * 3600_000
export const channels = ['preview', 'stable'] as const
export type Channel = typeof channels[number]
export type Preferences = { automatic: boolean; channel: Channel; last?: number; later?: string; until?: number }
export function preferences(raw: Partial<Preferences>): Preferences {
  return { automatic: raw.automatic !== false, channel: raw.channel === 'stable' ? 'stable' : 'preview',
    last: Number.isSafeInteger(raw.last) ? raw.last : undefined, later: raw.later,
    until: Number.isSafeInteger(raw.until) ? raw.until : undefined }
}
export function due(p: Preferences, now: number) {
  return p.automatic && (!p.last || now < p.last || now - p.last >= interval)
}
export function newer(version: string, current: string) {
  const parts = [version, current].map(v => {
    if (typeof v !== 'string' || !/^(0|[1-9]\d{0,8})(\.(0|[1-9]\d{0,8})){2}$/.test(v)) throw Error('Invalid version')
    return v.split('.').map(Number)
  })
  const i = parts[0].findIndex((n, i) => n !== parts[1][i])
  return i >= 0 && parts[0][i] > parts[1][i]
}
function secure(value: string) {
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw Error('Invalid update URL')
  return url
}
export function source(base: string, channel: Channel) {
  const url = secure(base)
  if (url.search || !url.pathname.endsWith('/')) throw Error('Expected release directory')
  return new URL('desktop-' + channel + '/desktop-' + channel + '.json', url).href
}
export function selectUpdate(data: unknown, base: string, channel: Channel, current: string, target: string) {
  const feed = data as { schemaVersion: number; channel: string; version: string; notes: string;
    assets: Record<string, { name: string; size: number; sha256: string }> }
  if (feed?.schemaVersion !== 1 || feed.channel !== channel || typeof feed.notes !== 'string' || feed.notes.length > 20000) throw Error('Invalid feed')
  const { version, notes } = feed
  if (!newer(version, current)) return
  const names: Record<string, string> = {
    'win32-x64-setup': 'SynBeat-' + version + '-win-x64-setup.exe',
    'win32-x64': 'SynBeat-' + version + '-win-x64.zip',
    'darwin-arm64': 'SynBeat-' + version + '-mac-arm64.zip',
    'linux-x64': 'synbeat_' + version + '_amd64.deb',
    'linux-arm64': 'synbeat_' + version + '_arm64.deb',
  }
  const asset = feed.assets?.[target]
  if (!Object.hasOwn(names, target) || !asset || asset.name !== names[target] || !Number.isSafeInteger(asset.size)
      || asset.size <= 0 || asset.size >= 2 ** 31 || typeof asset.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(asset.sha256)) throw Error('Invalid asset')
  const url = new URL('desktop-v' + version + '-' + channel + '/' + asset.name, secure(base)).href
  return { version, notes, name: asset.name, size: asset.size, sha256: asset.sha256, url }
}
export type Update = NonNullable<ReturnType<typeof selectUpdate>>

async function* bytes(url: string, limit: number, signal: AbortSignal) {
  for (let i = 0; i <= 5; i++) {
    const response = await fetch(secure(url), { signal, redirect: 'manual', credentials: 'omit', cache: 'no-store' })
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel()
      const location = response.headers.get('location')
      if (!location || ![301,302,303,307,308].includes(response.status)) throw Error('Update request failed')
      url = new URL(location, url).href
      continue
    }
    let count = 0
    const reader = response.body.getReader()
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) return
        count += value.length
        if (count > limit) throw Error('Oversized response')
        yield value
      }
    } finally { await reader.cancel().catch(() => {}) }
  }
  throw Error('Too many redirects')
}
export async function readFeed(url: string) {
  const chunks = []
  for await (const chunk of bytes(url, 128 * 1024, AbortSignal.timeout(15000))) chunks.push(chunk)
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
}
export async function download(update: Update, downloads: string, signal: AbortSignal, progress: (fraction: number) => void) {
  const folder = await mkdtemp(join(downloads, 'SynBeat-'))
  const file = join(folder, update.name)
  try {
    const hash = createHash('sha256')
    let size = 0
    const handle = await open(file + '.part', 'wx', 0o600)
    try {
      for await (const chunk of bytes(update.url, update.size, signal)) {
        await handle.writeFile(chunk)
        hash.update(chunk)
        size += chunk.length
        progress(size / update.size)
      }
    } finally { await handle.close() }
    if (size !== update.size || hash.digest('hex') !== update.sha256) throw Error('Integrity check failed')
    const { rename } = await import('node:fs/promises')
    await rename(file + '.part', file)
    return file
  } catch (error) {
    await rm(folder, { recursive: true, force: true })
    throw error
  }
}
