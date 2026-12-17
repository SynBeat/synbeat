import { TOOL_INLINE_BYTES } from '@synbeat/types'

// Always drain both streams. Retain a prefix and a circular tail, never a
// growing list of chunks. Leave room for the exit status and truncation note.
export class CommandOutput {
  private readonly half = (TOOL_INLINE_BYTES - 1024) / 2
  private readonly bytes = Buffer.allocUnsafe(this.half * 2)
  total = 0
  append(chunk: Buffer) {
    let offset = 0
    if (this.total < this.half) {
      offset = chunk.copy(this.bytes, this.total, 0, this.half - this.total)
      this.total += offset
    }
    while (offset < chunk.length) {
      const at = this.half + this.total % this.half
      const count = chunk.copy(this.bytes, at, offset)
      offset += count
      this.total += count
    }
  }
  render(suffix = '') {
    const omitted = this.total - this.bytes.length
    const pivot = this.half + this.total % this.half
    let raw = this.bytes.subarray(0, this.total)
    if (omitted > 0) {
      const tail = Buffer.concat([this.bytes.subarray(pivot), this.bytes.subarray(this.half, pivot)])
      // Drop incomplete UTF-8 characters at the cut, counting those bytes too.
      let end = this.half, start = 0
      while (start < 3 && (tail[start] & 192) === 128) start++
      let lead = end - 1
      while (lead > end - 4 && (this.bytes[lead] & 192) === 128) lead--
      const byte = this.bytes[lead]
      const width = byte >= 240 ? 4 : byte >= 224 ? 3 : byte >= 192 ? 2 : 1
      if (lead + width > end) end = lead
      raw = Buffer.concat([this.bytes.subarray(0, end),
        Buffer.from('\n[omitted ' + (omitted + this.half - end + start) + ' bytes]\n'), tail.subarray(start)])
    }
    // Invalid UTF-8 can expand on decoding. Keep the RPC and PostgreSQL text valid.
    const text = raw.toString('utf8').replaceAll('\0', '?')
    if (Buffer.byteLength(text + suffix) <= TOOL_INLINE_BYTES) return text + suffix
    const safe = Buffer.from(text)
    return safe.subarray(0, this.half).toString() + '\n[output truncated]\n' + safe.subarray(-this.half).toString() + suffix
  }
}
