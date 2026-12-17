import { describe, expect, it } from 'vitest'
import { runtimeStartupProgress } from './runtimeStartupProgress.js'

describe('room startup progress', () => {
  it('distinguishes preparing, provider wait and actual activity; ignores duplicate and late startup events', () => {
    const preparing = runtimeStartupProgress(undefined, 'run.started', { source: 'pi' }, '1')
    expect(preparing).toEqual({ phase: 'preparing', since: '1' })
    expect(runtimeStartupProgress(preparing, 'run.started', { source: 'sandbox' }, '2')).toBe(preparing)
    const waiting = runtimeStartupProgress(preparing, 'runtime.timing', { phase: 'model_request' }, '3')
    expect(waiting).toEqual({ phase: 'waiting', since: '3' })
    expect(runtimeStartupProgress(waiting, 'run.started', { source: 'pi' }, '4')).toBe(waiting)
    expect(runtimeStartupProgress(waiting, 'runtime.timing', { phase: 'model_request' }, '5')).toBe(waiting)
    const active = runtimeStartupProgress(waiting, 'reasoning_delta', {}, '6')
    expect(active).toEqual({ phase: 'active', since: '6' })
    expect(runtimeStartupProgress(active, 'runtime.timing', { phase: 'model_request' }, '7')).toBe(active)
  })
  it('does not invent model dispatch or reasoning for uninstrumented harnesses', () => {
    expect(runtimeStartupProgress(undefined, 'run.started', { source: 'opencode' }, '1')).toBeUndefined()
    expect(runtimeStartupProgress(undefined, 'tool_call', {}, '2')).toEqual({ phase: 'active', since: '2' })
    expect(runtimeStartupProgress(undefined, 'text_delta', {}, '3')).toEqual({ phase: 'active', since: '3' })
  })
})
