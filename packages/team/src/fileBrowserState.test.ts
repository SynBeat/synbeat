import { setLanguage } from './language'
import { beforeAll, afterAll, describe, expect, it } from 'vitest'
import { filePreviewKind, fileReferenceText, isWithinFilePath, remapFilePath, sortedFileEntries } from './fileBrowserState'
import type { WorkspaceFile } from './api'

describe('conversation file browsing', () => {
  it('renders HTML as text, previews PDF and never reads a large text file as small text', () => {
    expect(filePreviewKind('report.md', 20)).toBe('markdown')
    expect(filePreviewKind('demo.html', 20)).toBe('text')
    expect(filePreviewKind('report.pdf', 1000000)).toBe('pdf')
    expect(filePreviewKind('long.md', 300000)).toBe('download')
    expect(filePreviewKind('slides.pptx', 20)).toBe('download')
  })
  it('keeps file operations inside a path boundary instead of matching name prefixes', () => {
    expect(isWithinFilePath('docs/a.md', 'docs')).toBe(true)
    expect(isWithinFilePath('docs-old/a.md', 'docs')).toBe(false)
    expect(remapFilePath('docs/a.md', 'docs', 'notes')).toBe('notes/a.md')
    expect(remapFilePath('docs-old/a.md', 'docs', 'notes')).toBe('docs-old/a.md')
  })
  it('keeps folders first without mutating the cached response', () => {
    const entries = [{ path: 'b.md' }, { path: 'docs', is_dir: true }, { path: 'a.md' }] as WorkspaceFile[]
    expect(sortedFileEntries(entries).map(item => item.path)).toEqual(['docs', 'a.md', 'b.md'])
    expect(entries[0].path).toBe('b.md')
  })
  it('makes references explicit, bounded, and independent of other workspace paths', () => {
    expect(fileReferenceText({ path: 'notes/"draft".md' })).toBe('请参考当前会话的文件："notes/\\"draft\\".md"')
    const text = fileReferenceText({ path: 'brief.md', excerpt: 'a'.repeat(5000) })
    expect(text.split('引用内容：\n')[1]).toHaveLength(4000)
  })
})

// The assertions in this suite check the Chinese UI copy.
beforeAll(() => setLanguage('zh-CN'))
afterAll(() => setLanguage('system'))
