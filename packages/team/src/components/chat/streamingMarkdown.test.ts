import { describe, expect, it } from 'vitest'
import { STREAM_PART, streamingCuts, streamingParts, type FinishedPart } from './streamingMarkdown'

/** The cuts of `text`, in reading order, as the blocks that start there. */
const starts = (text: string) => streamingCuts(text).reverse().map(offset => text.slice(offset).split('\n')[0])

describe('where a reply that is still being written can be cut', () => {
  it('cuts between two paragraphs at the start of the later one', () => {
    expect(streamingCuts('Para one.\n\nPara two is still being wri')).toEqual([11])
  })
  it('keeps the two latest cuts, the latest first', () => {
    const text = 'One.\n\nTwo.\n\nThree.\n\nFour is being written'
    expect(starts(text)).toEqual(['Three.', 'Four is being written'])
    expect(streamingCuts('One paragraph without a blank line')).toEqual([])
  })
  it('reads a blank line that holds spaces, and CRLF ends, as the same separation', () => {
    expect(starts('One.   \r\n   \r\nTwo.')).toEqual(['Two.'])
  })
  it('cuts after a heading, a thematic break, a setext heading and a table', () => {
    expect(starts('# Title\n\nBody')).toEqual(['Body'])
    expect(starts('Para\n\n---\n\nAfter')).toEqual(['---', 'After'])
    expect(starts('Title\n=====\n\nBody')).toEqual(['Body'])
    expect(starts('Para\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\nAfter')).toEqual(['After'])
  })
})

describe('what a cut never separates', () => {
  it('nothing inside a fenced block, and nothing after one that is still open', () => {
    expect(starts('Before.\n\n```ts\nconst a = 1\n\ncode with a blank line\n```\n\nAfter')).toEqual(['```ts', 'After'])
    expect(starts('Before.\n\n```txt\n[first]: not a definition here\n\nstill code')).toEqual(['```txt'])
    // Three backticks with a backtick in what follows are inline code in a paragraph, not a fence.
    expect(starts('Before.\n\n```a```b\n\nAfter')).toEqual(['```a```b', 'After'])
  })
  it('the items of a list, and the paragraphs around one', () => {
    expect(starts('- one\n\n- two\n\n- three')).toEqual([])
    expect(starts('1. one\n2. two\n\n3. three')).toEqual([])
    expect(starts('Intro\n\n- item')).toEqual([])
    expect(starts('1. one\n\nParagraph after the list')).toEqual([])
  })
  it('a quote from its lazy continuation and from what follows it', () => {
    expect(starts('> quote\nlazy line\n\nAfter')).toEqual([])
    expect(starts('> quote\n\n> more\n\nAfter')).toEqual([])
  })
  it('indented code and continuation from their neighbours', () => {
    expect(starts('Para\n\n    indented code\n\nAfter')).toEqual([])
    expect(starts('- item\n\n  continuation\n\nAfter')).toEqual([])
  })
  it('raw HTML from what it may hold, or what it may be part of', () => {
    expect(starts('<div>\n\ntext held by the block\n\n</div>\n\nAfter')).toEqual(['After'])
    expect(starts('<!-- a comment\n\nstill the comment -->\n\nAfter')).toEqual(['After'])
    expect(starts('<b>Bold</b> at the start of a paragraph\n\nAfter')).toEqual([])
    expect(starts('Para\n\n<div>inline html on its own line</div>\n')).toEqual([])
  })
  it('a fence inside a list item, or one that a fence-like line of indented code leaves open', () => {
    // The fence of a nested item is indented. Its content need not be, and may hold blank lines.
    expect(starts('- item\n\n    ```\n\ncode at column 0\n\nmore code\n    ```\n\nAfter')).toEqual(['After'])
    // Indented code holds a fence-like line. The real fence that follows is not its closing one.
    expect(starts('Before.\n\n    ```\n\nPara.\n\n```\ncode\n\nmore code\n```\n\nAfter.')).toEqual([])
    expect(starts('Before.\n\n```txt\ncode\n\n    ```\n\nstill code\n```\n\nAfter.')).toEqual(['```txt', 'After.'])
  })
  it('a line that holds only no-break spaces, which is a paragraph and not a blank line', () => {
    // "Two." continues the paragraph of "One.", so nothing is cut next to either.
    expect(starts('One.\n\u00a0\nTwo.\n\nThree.')).toEqual([])
    expect(starts('One.\n \t \nTwo.\n\nThree.')).toEqual(['Two.', 'Three.'])
  })
  it('the whole reply, once it holds a link or footnote definition', () => {
    expect(starts('Para.\n\n[ref]: https://example.com\n\nUse [ref][]')).toEqual([])
    expect(starts('Text[^1]\n\n[^1]: the note\n\nMore')).toEqual([])
  })
})

describe('the parts a reply is parsed in while it grows', () => {
  const paragraph = (n: number) => `Paragraph ${n} explains what was measured before the change and what the same measurement gave afterwards, on one machine.`
  const reply = Array.from({ length: 160 }, (_, index) => paragraph(index + 1)).join('\n\n')
  const cover = (text: string, parts: Array<[number, number]>) => {
    expect(parts[0][0]).toBe(0)
    expect(parts.at(-1)?.[1]).toBe(text.length)
    for (let index = 1; index < parts.length; index++) expect(parts[index][0]).toBe(parts[index - 1][1])
  }

  it('shows a short reply as one part and starts a second one at the block before the last', () => {
    const finished: FinishedPart[] = []
    const single = 'One paragraph, still being wri'
    expect(streamingParts(single, finished)).toEqual([[0, single.length]])
    const text = 'One.\n\nTwo.\n\nThree is being written'
    expect(streamingParts(text, finished)).toEqual([[0, 6], [6, text.length]])
    expect(finished).toEqual([])
  })
  it('finishes a part once the text after the finished ones has grown by STREAM_PART', () => {
    const finished: FinishedPart[] = []
    let widest = 0
    for (let length = STREAM_PART; length <= reply.length; length += 137) {
      const parts = streamingParts(reply.slice(0, length), finished)
      cover(reply.slice(0, length), parts)
      widest = Math.max(widest, parts.length)
      // Every finished part is a whole number of blocks and at least STREAM_PART long.
      for (const part of finished) {
        expect(part.size).toBeGreaterThanOrEqual(STREAM_PART - paragraph(0).length)
        expect(reply[part.end - 1]).toBe('\n')
        expect(reply[part.start]).toBe('P')
      }
      // The open part begins at a block start.
      expect(reply[parts.at(-1)![0]]).toBe('P')
    }
    // 160 paragraphs: a handful of parts, not one per block.
    expect(widest).toBeLessThanOrEqual(7)
    expect(finished.length).toBeLessThanOrEqual(6)
  })
  it('joins two finished parts of the same size, so the parts stay few as the reply grows', () => {
    const finished: FinishedPart[] = []
    streamingParts(reply, finished)
    const sizes = finished.map(part => part.size)
    for (let index = 1; index < sizes.length; index++) expect(sizes[index]).toBeLessThanOrEqual(sizes[index - 1] * 2)
  })
  it('starts over for another reply, or when a definition appears and reaches back', () => {
    const finished: FinishedPart[] = []
    for (let length = STREAM_PART; length <= reply.length; length += 137) streamingParts(reply.slice(0, length), finished)
    expect(finished.length).toBeGreaterThan(1)
    expect(streamingParts(reply.slice(0, 40), finished)).toEqual([[0, 40]])
    expect(finished).toEqual([])
    streamingParts(reply, finished)
    const withDefinition = reply + '\n\n[ref]: https://example.com'
    expect(streamingParts(withDefinition, finished)).toEqual([[0, withDefinition.length]])
    expect(finished).toEqual([])
  })
})
