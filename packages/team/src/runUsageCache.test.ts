import { describe, expect, it } from 'vitest'
import type { RunUsage } from './api'
import { completedRunUsage, rememberRunUsage } from './runUsageCache'

const usage = (patch: Partial<RunUsage> = {}): RunUsage => ({ run_id: 'run', models: [], sources: [], chain: null,
  input: 1, output: 2, total: 3, cache_read: 0, cache_write: 0, records: 1, reported: 1, partial: 0, unknown: 0, active: 0,
  input_reported: 1, output_reported: 2, cache_read_reported: 0, cache_write_reported: 0, ...patch })

describe('finished run usage', () => {
  it('reuses a complete report of a finished run and replaces it with a newer one', () => {
    const first = usage()
    rememberRunUsage('run', first)
    expect(completedRunUsage('run')).toBe(first)
    const newer = usage({ total: 9 })
    rememberRunUsage('run', newer)
    expect(completedRunUsage('run')).toBe(newer)
  })
  it('keeps no report that may still change', () => {
    for (const patch of [{ partial: 1 }, { unknown: 2 }, { active: 1 }]) {
      rememberRunUsage('pending', usage(patch))
      expect(completedRunUsage('pending')).toBeUndefined()
    }
  })
  it('stays bounded', () => {
    for (let index = 0; index < 205; index++) rememberRunUsage('run-' + index, usage({ run_id: 'run-' + index }))
    expect(completedRunUsage('run-0')).toBeUndefined()
    expect(completedRunUsage('run-4')).toBeUndefined()
    expect(completedRunUsage('run-5')?.run_id).toBe('run-5')
    expect(completedRunUsage('run-204')?.run_id).toBe('run-204')
  })
})
