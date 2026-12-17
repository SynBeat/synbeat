import { readFile, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'

export const TEAM_DOCUMENT = 'synbeat://team/index.html'
const mime: Record<string, string> = { html: 'text/html; charset=utf-8', js: 'text/javascript', css: 'text/css', woff2: 'font/woff2', svg: 'image/svg+xml', png: 'image/png', ico: 'image/x-icon', json: 'application/json' }
export async function teamContent(request: Request, root: string): Promise<Response> {
  const url = new URL(request.url)
  if (request.method !== 'GET' || url.protocol !== 'synbeat:' || url.hostname !== 'team' || url.username || url.password || url.port) return new Response(null, { status: 403 })
  try {
    const path = decodeURIComponent(url.pathname)
    if (path.includes('\\') || path.includes('\0') || path.split('/').includes('..')) return new Response(null, { status: 403 })
    const base = await realpath(root)
    const file = await realpath(join(base, path === '/' ? 'index.html' : path.slice(1)))
    const part = relative(base, file)
    if (!part || isAbsolute(part) || part === '..' || part.startsWith(`..${sep}`)) return new Response(null, { status: 403 })
    const type = mime[file.split('.').at(-1)!]
    if (!type) return new Response(null, { status: 404 })
    return new Response(new Uint8Array(await readFile(file)), { headers: {
      'Content-Type': type, 'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'",
      'X-Content-Type-Options': 'nosniff',
    } })
  } catch { return new Response(null, { status: 404 }) }
}
