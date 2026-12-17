import { describe, expect, it } from 'vitest'
import { PiUsageAccumulator } from './pi-usage.js'
describe('Pi per-turn usage', () => {
  it('counts newly finished assistant requests, includes cache once, and ignores duplicate notifications and other roles', () => {
    const accumulator = new PiUsageAccumulator(), message = { role: 'assistant', usage: { input: 10, output: 5, cacheRead: 30, cacheWrite: 2 } }
    accumulator.accept({ type: 'message_end', message }); accumulator.accept({ type: 'message_end', message })
    accumulator.accept({ type: 'message_end', message: { role: 'assistant', usage: { input: 20, output: 7, cacheRead: 0, cacheWrite: 0 } } })
    accumulator.accept({ type: 'message_end', message: { role: 'toolResult', usage: { input: 999 } } })
    expect(accumulator.usage).toEqual({ input: 62, output: 12, cacheRead: 30, cacheWrite: 2 })
  })
  it('does not mistake SDK zero placeholders or history snapshots for provider-reported usage', () => {
    const accumulator = new PiUsageAccumulator()
    accumulator.accept({ type: 'agent_end', messages: [{ role: 'assistant', usage: { input: 99, output: 2 } }] })
    accumulator.accept({ type: 'message_end', message: { role: 'assistant', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } })
    expect(accumulator.usage).toBeUndefined()
  })
})
