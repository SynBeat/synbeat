import { HttpError } from '@synbeat/core'

/** Keep profile images small and inert; SVG and remote URLs are never accepted. */
export function validateAvatarDataUrl(value: unknown): string | null {
  if (value === null || value === '') return null
  if (typeof value !== 'string') throw new HttpError(422, '头像格式无效。')
  const match = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value)
  if (!match || match[2].length > 88_000) throw new HttpError(422, '请选择小于 64 KB 的 PNG、JPEG 或 WebP 图片。')
  const bytes = Buffer.from(match[2], 'base64')
  if (!bytes.length || bytes.length > 64_000 || bytes.toString('base64') !== match[2]) throw new HttpError(422, '头像图片无效或过大。')
  const valid = match[1] === 'png' ? bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    : match[1] === 'jpeg' ? bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[bytes.length - 2] === 0xff && bytes[bytes.length - 1] === 0xd9
      : bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP'
  if (!valid) throw new HttpError(422, '头像图片内容与格式不匹配。')
  return value
}
