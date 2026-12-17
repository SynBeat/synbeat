import { describe, expect, it } from 'vitest'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { downloadContentDisposition, resolveWorkspacePath } from './workspace.js'

describe('Workspace file responses', () => {
  it('encodes Unicode filenames without placing Unicode in the fallback header', () => {
    const value = downloadContentDisposition('课程简介与自我探索.png')
    expect(value).toMatch(/filename="_+\.png"/)
    expect(value).toContain("filename*=UTF-8''%E8%AF%BE%E7%A8%8B")
    expect([...value].every((char) => char.charCodeAt(0) <= 0x7f)).toBe(true)
  })

  it('neutralizes quotes and backslashes in the fallback filename', () => {
    const value = downloadContentDisposition('a"b\\c.txt')
    expect(value).toContain('filename="a_b_c.txt"')
  })

  it('keeps resolved paths inside the Workspace root', () => {
    expect(resolveWorkspacePath(tmpdir(), 'synbeat-workspace-test/folder/file.txt')).toContain(join(tmpdir(), 'synbeat-workspace-test', 'folder', 'file.txt'))
  })
})
