import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it } from 'vitest'
import { childWritePaths, SubagentWrites } from './subagent-writes.js'

it('keeps write ownership after a tool finishes while allowing independent files and the same child', () => {
  const guard = new SubagentWrites()
  guard.claim('A', ['a']); guard.claim('B', ['b']); guard.claim('A', ['a'])
  expect(() => guard.claim('B', ['a'])).toThrow('SUBAGENT_WRITE_CONFLICT')
  expect(() => guard.claim('B', ['new', 'a'])).toThrow('SUBAGENT_WRITE_CONFLICT')
  expect(() => guard.claim('C', ['new'])).not.toThrow() // multi-path claim is atomic
  expect(() => new SubagentWrites().claim('B', ['a'])).not.toThrow() // next turn is independent
})

it('prevents commands bypassing file ownership in both scheduling orders', () => {
  const guard = new SubagentWrites()
  guard.claim('A', ['a'])
  expect(() => guard.claim('B', null)).toThrow('SUBAGENT_WRITE_CONFLICT')
  guard.claim('A', null)
  expect(() => guard.claim('B', ['unrelated'])).toThrow('SUBAGENT_WRITE_CONFLICT')
  expect(() => guard.claim('B', null)).toThrow('SUBAGENT_WRITE_CONFLICT')
  guard.claim('A', ['another'])
})

it('normalizes remote path aliases without inspecting the Hub filesystem', () => {
  const paths = ['notes.txt', './notes.txt', 'other/../notes.txt', '/workspace/notes.txt']
  expect(new Set(paths.flatMap(path => childWritePaths('write', {path}, '/hub/scratch', true)!)).size).toBe(1)
  expect(childWritePaths('read', {path:'notes.txt'}, '/hub', true)).toBeUndefined()
  expect(childWritePaths('synbeat_bash', {command:'anything'}, '/hub', true)).toBeNull()
})

it('resolves native symlink ancestors and all paths in a patch', () => {
  const root = mkdtempSync(join(tmpdir(), 'child-writes-'))
  try {
    mkdirSync(join(root, 'dir')); symlinkSync(join(root, 'dir'), join(root, 'alias'), 'dir')
    expect(childWritePaths('write', {path:'alias/new.txt'}, root)).toEqual(childWritePaths('write', {path:'dir/new.txt'}, root))
    writeFileSync(join(root, 'dir/existing'), 'old')
    expect(childWritePaths('edit', {filePath:'alias/existing'}, root)).toEqual(childWritePaths('edit', {filePath:'dir/existing'}, root))
    expect(childWritePaths('apply_patch', {patchText:'*** Update File: dir/a\n*** Move to: dir/b\n*** Delete File: dir/c'}, root)).toHaveLength(3)
  } finally { rmSync(root, {recursive:true,force:true}) }
})
