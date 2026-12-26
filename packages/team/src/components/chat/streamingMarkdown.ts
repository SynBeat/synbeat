/** A reply that is still being written is parsed in parts. Text before a cut never changes, so the
 *  part it belongs to is parsed once; the last blocks are parsed again while the reply grows.
 *
 *  A cut is the start of a line after a blank line, where neither side can read differently on its
 *  own: no fenced or raw HTML block is open, the block before the blank line is one that a blank
 *  line ends, and the line after it begins a block of its own. Lists, quotes, indented code and
 *  raw HTML can reach across a blank line, so no cut is made next to them. A link or footnote
 *  definition outside a fenced or raw HTML block reaches back into the whole reply: then there are
 *  no cuts at all. */

const listItem = /^(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)/
const heading = /^ {0,3}#{1,6}(?:[ \t]|$)/
const rule = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:_[ \t]*){3,}|(?:\*[ \t]*){3,})$/
const fence = /^ *(`{3,}|~{3,})(.*)$/
const quote = /^ *>/
const definition = /^[ \t]{0,3}\[[^\]\n]*\]:/
const containers = new Set('address article aside base basefont blockquote body caption center col colgroup dd details dialog dir div dl dt fieldset figcaption figure footer form frame frameset h1 h2 h3 h4 h5 h6 head header hr html iframe legend li link main menu menuitem nav noframes ol optgroup option p param search section summary table tbody td tfoot th thead title tr track ul'.split(' '))

/** The line begins a block of its own: nothing indented, quoted, listed, defined or raw HTML. */
const plain = (line: string) => !/^[\s><\[]/.test(line) && !listItem.test(line)

/** What ends the raw HTML block this line opens, or null when it opens none. */
function htmlCloser(line: string): RegExp | null {
  const raw = /^ *<(script|pre|style|textarea)[\s>]/i.exec(line)
  if (raw) return new RegExp(`</${raw[1]}[\\s>]`, 'i')
  if (/^ *<!--/.test(line)) return /-->/
  if (/^ *<\?/.test(line)) return /\?>/
  if (/^ *<!\[CDATA\[/.test(line)) return /\]\]>/
  if (/^ *<!/.test(line)) return />/
  const container = /^ *<([a-z][a-z0-9]*)(?:\s[^<>]*)?>\s*$/i.exec(line)
  return container && containers.has(container[1].toLowerCase()) ? new RegExp(`</${container[1]}[\\s>]`, 'i') : null
}

/** Starts of the last blocks of `text` that can begin a part, the latest first, at most two of them.
 *  A reply without a blank line yet, or with a definition anywhere, has none. */
export function streamingCuts(text: string): number[] {
  const cuts: number[] = []
  let openFence = '', openFenceIndented = false, closer: RegExp | null = null
  // Whether the paragraph the last line is in is plain, and whether that line ended a block of its own.
  let paragraph: boolean | null = null, closed = false
  let afterBlank = false, reaching = false
  let offset = 0
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '')
    // A fence may be indented at the top level, or further inside a list item. A line of the one
    // kind never closes a fence of the other, so a fence-like line of indented code cannot leave a
    // real fence open behind it.
    const indented = /^[ \t]{4}/.test(line)
    if (openFence) {
      const marker = line.trim()
      if (indented === openFenceIndented && marker[0] === openFence[0] && marker.length >= openFence.length && /^(`+|~+)$/.test(marker)) { openFence = ''; closed = true }
    } else if (closer) {
      if (closer.test(line)) { closer = null; closed = true }
    } else if (/^[ \t]*$/.test(line)) {
      if (paragraph !== null) closed = paragraph
      paragraph = null
      afterBlank = true
    } else {
      // After a blank line a line continues nothing. Without one, it may be the lazy continuation
      // of a list item, a quote or a definition.
      const lazy: boolean = !afterBlank && paragraph === null && reaching
      // A definition, wherever it is, is for the whole reply.
      if (definition.test(line)) return []
      if (afterBlank && closed && plain(line) && !line.startsWith('|')) {
        cuts.push(offset)
        if (cuts.length > 2) cuts.shift()
      }
      afterBlank = false
      const marked = fence.exec(line)
      const html = htmlCloser(line)
      reaching = quote.test(line) || listItem.test(line) || /^ *</.test(line) || /^[ \t]*\[/.test(line)
      if (marked && !(marked[1][0] === '`' && marked[2].includes('`'))) { openFence = marked[1]; openFenceIndented = indented; paragraph = null; closed = false }
      else if (html) { closer = html; paragraph = null; closed = false }
      else if (heading.test(line) || rule.test(line)) { paragraph = null; closed = true }
      else if (reaching) { paragraph = null; closed = false }
      else paragraph = (paragraph ?? !lazy) && plain(line)
    }
    offset += raw.length + 1
  }
  return cuts.reverse()
}

export type FinishedPart = { start: number; end: number; size: number }

/** Growth between two finished parts of a reply. */
export const STREAM_PART = 1024

const sizeClass = (size: number) => Math.floor(Math.log2(size / STREAM_PART))

/** Where the parts of `text` begin and end, in reading order, given the parts finished so far. The
 *  last part holds the block being written and the one before it. Once the text after the finished
 *  parts has grown by STREAM_PART, the text up to the last cut becomes another finished part; two of
 *  the same size join into one, so a long reply has a handful of parts rather than hundreds. */
export function streamingParts(text: string, finished: FinishedPart[]): Array<[number, number]> {
  let start = finished.at(-1)?.end ?? 0
  const cuts = streamingCuts(text)
  // Another reply that is shorter, or a definition that now reaches back into what came before.
  if (start > text.length || !cuts.length) finished.length = 0
  else {
    const end = cuts[0]
    let size = end - start
    if (size >= STREAM_PART) {
      finished.push({ start, end, size })
      while (finished.length >= 2 && sizeClass(finished[finished.length - 2].size) === sizeClass(size)) {
        const first = finished[finished.length - 2], last = finished[finished.length - 1]
        finished.splice(finished.length - 2, 2, { start: first.start, end: last.end, size: first.size + last.size })
        size = first.size + last.size
      }
    }
  }
  start = finished.at(-1)?.end ?? 0
  const parts = finished.map((part): [number, number] => [part.start, part.end])
  const open = cuts[1] ?? -1
  if (open > start) parts.push([start, open])
  parts.push([Math.max(start, open), text.length])
  return parts
}
