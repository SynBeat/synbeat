import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { moveWorkspaceEntry } from './workspaceMove.js'

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return { ...fs, renameSync: vi.fn(fs.renameSync), cpSync: vi.fn(fs.cpSync), rmSync: vi.fn(fs.rmSync) }
})

let root: string, source: string, target: string
beforeEach(async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs')
  vi.mocked(renameSync).mockReset().mockImplementation(actual.renameSync)
  vi.mocked(cpSync).mockReset().mockImplementation(actual.cpSync)
  vi.mocked(rmSync).mockReset().mockImplementation(actual.rmSync)
  root = mkdtempSync(join(tmpdir(), 'synbeat-move-'))
  mkdirSync(join(root, 'shared'))
  source = join(root, 'source')
  target = join(root, 'shared', 'target')
})
afterEach(() => { rmSync(root, { recursive: true, force: true }); vi.clearAllMocks() })

function crossProject(): void {
  vi.mocked(renameSync).mockImplementationOnce(() => { throw Object.assign(new Error('cross project'), { code: 'EXDEV' }) })
}

function expectNoStaging(): void { expect(readdirSync(join(root, 'shared'))).not.toContainEqual(expect.stringMatching(/^\.synbeat-move-/)) }

describe('moveWorkspaceEntry', () => {
  it('uses rename directly when the filesystem permits it', () => {
    writeFileSync(source, 'same project')
    moveWorkspaceEntry(source, target)
    expect(readFileSync(target, 'utf8')).toBe('same project')
    expect(existsSync(source)).toBe(false)
    expect(cpSync).not.toHaveBeenCalled()
  })

  it.each(['file', 'directory'])('moves a %s across an EXDEV boundary', (kind) => {
    if (kind === 'directory') { mkdirSync(join(source, 'nested'), { recursive: true }); writeFileSync(join(source, 'nested', 'report.md'), 'complete') }
    else writeFileSync(source, 'complete')
    crossProject()
    moveWorkspaceEntry(source, target)
    expect(readFileSync(kind === 'directory' ? join(target, 'nested', 'report.md') : target, 'utf8')).toBe('complete')
    expect(existsSync(source)).toBe(false)
    expectNoStaging()
  })

  it('retains the source and removes partial copies when the target quota is exhausted', () => {
    writeFileSync(source, 'must survive')
    crossProject()
    vi.mocked(cpSync).mockImplementationOnce((_from, to) => {
      writeFileSync(to, 'partial')
      throw Object.assign(new Error('quota exhausted'), { code: 'EDQUOT' })
    })
    expect(() => moveWorkspaceEntry(source, target)).toThrow('quota exhausted')
    expect(readFileSync(source, 'utf8')).toBe('must survive')
    expect(existsSync(target)).toBe(false)
    expectNoStaging()
  })

  it('does not replace a destination created during copying', () => {
    writeFileSync(source, 'source')
    writeFileSync(target, 'someone else')
    crossProject()
    expect(() => moveWorkspaceEntry(source, target)).toThrow('Target path already exists')
    expect(readFileSync(source, 'utf8')).toBe('source')
    expect(readFileSync(target, 'utf8')).toBe('someone else')
    expectNoStaging()
  })

  it('retains the source if publishing a completed copy fails', () => {
    writeFileSync(source, 'must survive')
    crossProject()
    vi.mocked(renameSync).mockImplementationOnce(() => { throw new Error('publication denied') })
    expect(() => moveWorkspaceEntry(source, target)).toThrow('publication denied')
    expect(readFileSync(source, 'utf8')).toBe('must survive')
    expect(existsSync(target)).toBe(false)
    expectNoStaging()
  })
  it('does not fall back for permission failures', () => {
    writeFileSync(source, 'private')
    vi.mocked(renameSync).mockImplementationOnce(() => { throw Object.assign(new Error('denied'), { code: 'EACCES' }) })
    expect(() => moveWorkspaceEntry(source, target)).toThrow('denied')
    expect(cpSync).not.toHaveBeenCalled()
    expect(existsSync(source)).toBe(true)
  })

  it('retains both copies if deleting the source fails after publication', async () => {
    writeFileSync(source, 'complete')
    crossProject()
    const actual = await vi.importActual<typeof import('node:fs')>('node:fs')
    vi.mocked(rmSync).mockImplementationOnce(actual.rmSync).mockImplementationOnce(() => { throw new Error('source busy') })
    expect(() => moveWorkspaceEntry(source, target)).toThrow('source busy')
    expect(readFileSync(source, 'utf8')).toBe('complete')
    expect(readFileSync(target, 'utf8')).toBe('complete')
  })

  it.skipIf(process.platform === 'win32')('preserves symlinks without copying their targets', () => {
    mkdirSync(source)
    symlinkSync('../outside.txt', join(source, 'link'))
    crossProject()
    moveWorkspaceEntry(source, target)
    expect(existsSync(join(target, 'link'))).toBe(false)
    expect(readdirSync(target)).toEqual(['link'])
  })
})
