import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, lstat, mkdir, mkdtemp, open, rename, rm } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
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
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw new InvalidUpdate('Invalid update URL')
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

class InvalidUpdate extends Error {}

async function responseFor(request: typeof fetch, url: string, offset: number, signal: AbortSignal) {
  for (let i = 0; i <= 5; i++) {
    const response = await request(secure(url), { signal, redirect: 'manual', credentials: 'omit', cache: 'no-store',
      ...(offset ? { headers: { Range: 'bytes=' + offset + '-' } } : {}) })
    if (![301,302,303,307,308].includes(response.status)) return response
    await response.body?.cancel()
    const location = response.headers.get('location')
    if (!location) throw new InvalidUpdate('Missing update location')
    url = new URL(location, url).href
  }
  throw new InvalidUpdate('Too many redirects')
}

export async function readFeed(url: string, request: typeof fetch = fetch) {
  const response = await responseFor(request, url, 0, AbortSignal.timeout(30000))
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel()
    throw Error('Update request failed')
  }
  const reader = response.body.getReader(), chunks = []
  let size = 0
  try {
    while (true) {
      const {done, value} = await reader.read()
      if (done) break
      if ((size += value.length) > 128 * 1024) throw Error('Oversized response')
      chunks.push(value)
    }
  } finally { await reader.cancel().catch(() => {}) }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
}

// Only signed asset digests identify cached partials. Never persist temporary
// GitHub redirect URLs, and never expose a partial file as an installer.
export async function download(update: Update, downloads: string, signal: AbortSignal, progress: (fraction: number) => void,
    request: typeof fetch = fetch, cache?: string) {
  signal.throwIfAborted()
  if (!/^[a-f0-9]{64}$/.test(update.sha256) || !/^[A-Za-z0-9._-]+\.(?:exe|deb|zip)$/.test(update.name)) throw new InvalidUpdate('Invalid asset')
  const folder = await mkdtemp(join(downloads, 'SynBeat-'))
  const file = join(folder, update.name), part = file + '.part'
  const saved = cache && join(cache, update.sha256 + '.part')
  let size = 0, restored = false
  try {
    if (saved) {
      await mkdir(cache!, {recursive:true, mode:0o700})
      const info = await lstat(saved).catch(error => { if (error.code !== 'ENOENT') throw error })
      if (info) {
        if (!info.isFile() || info.nlink !== 1 || info.size > update.size) throw new InvalidUpdate('Invalid cached update')
        await copyFile(saved, part, constants.COPYFILE_EXCL)
        restored = true
        size = info.size
      }
    }
    const handle = await open(part, restored ? 'r+' : 'wx+', 0o600)
    try {
      if (size) progress(size / update.size)
      for (let attempt = 0; size < update.size; attempt++) {
        signal.throwIfAborted()
        // Limit stalls, not total transfer duration. Abort reaches the Chromium
        // request even when the network disconnects while waiting for bytes.
        const stall = new AbortController()
        const live = AbortSignal.any([signal, stall.signal])
        let timer: ReturnType<typeof setTimeout>
        const reset = () => { clearTimeout(timer); timer = setTimeout(() => stall.abort(), 45000) }
        reset()
        let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
        try {
          const response = await responseFor(request, update.url, size, live)
          reader = response.body?.getReader()
          if (response.status === 206) {
            const expected = 'bytes ' + size + '-' + (update.size - 1) + '/' + update.size
            if (!size || response.headers.get('content-range') !== expected) throw new InvalidUpdate('Invalid update range')
          } else if (response.status === 200) {
            if (size) { await handle.truncate(0); size = 0; progress(0) }
          } else if (response.status === 416 && size) {
            await handle.truncate(0); size = 0; progress(0)
            throw Error('Restart update')
          } else if (response.status >= 500 || response.status === 408 || response.status === 429) {
            throw Error('Update temporarily unavailable')
          } else throw new InvalidUpdate('Update request failed')
          if (!reader) throw Error('Missing update body')
          while (true) {
            const {done, value} = await reader.read()
            if (done) break
            live.throwIfAborted()
            if (size + value.length > update.size) throw new InvalidUpdate('Oversized response')
            if (!value.length) continue
            for (let offset = 0; offset < value.length;) {
              const {bytesWritten} = await handle.write(value, offset, value.length - offset, size)
              if (!bytesWritten) throw new InvalidUpdate('Could not write update')
              offset += bytesWritten
              size += bytesWritten
            }
            reset()
            progress(size / update.size)
          }
          if (size < update.size) throw Error('Incomplete download')
        } catch (error) {
          if (error instanceof InvalidUpdate || attempt >= 3 || signal.aborted) throw error
        } finally {
          clearTimeout(timer!)
          await reader?.cancel().catch(() => {})
        }
        if (size < update.size) await delay(500 * 2 ** attempt, undefined, {signal})
      }
      signal.throwIfAborted()
      const hash = createHash('sha256')
      for await (const chunk of handle.createReadStream({start:0, autoClose:false})) {
        signal.throwIfAborted()
        hash.update(chunk)
      }
      if ((await handle.stat()).size !== update.size || hash.digest('hex') !== update.sha256) throw new InvalidUpdate('Integrity check failed')
    } finally { await handle.close() }
    signal.throwIfAborted()
    await rename(part, file)
    if (saved) await rm(saved, {force:true}).catch(() => {})
    return file
  } catch (error) {
    if (saved) {
      if (error instanceof InvalidUpdate) await rm(saved, {force:true}).catch(() => {})
      else if (size > 0 && size < update.size) {
        const temp = saved + '.' + randomUUID()
        try {
          await copyFile(part, temp, constants.COPYFILE_EXCL)
          await rename(temp, saved)
        } catch { await rm(temp, {force:true}).catch(() => {}) }
      }
    }
    await rm(folder, { recursive: true, force: true })
    throw error
  }
}
