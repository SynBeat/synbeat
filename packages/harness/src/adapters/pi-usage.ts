import type { TokenUsage } from '@synbeat/types'

/** Pi input excludes cached input. Only newly finished assistant messages belong to this turn. */
export class PiUsageAccumulator {
  private seen = new WeakSet<object>()
  usage?: TokenUsage
  add(usage: TokenUsage) {
    this.usage = { input: (this.usage?.input ?? 0) + usage.input, output: (this.usage?.output ?? 0) + usage.output,
      cacheRead: (this.usage?.cacheRead ?? 0) + (usage.cacheRead ?? 0), cacheWrite: (this.usage?.cacheWrite ?? 0) + (usage.cacheWrite ?? 0) }
  }
  accept(event: unknown) {
    const e = event as { type?: string; message?: { role?: string; usage?: Record<string, unknown> } }
    if (e?.type !== 'message_end' || e.message?.role !== 'assistant' || !e.message.usage || this.seen.has(e.message)) return
    this.seen.add(e.message)
    const raw = e.message.usage
    const number = (key: string) => typeof raw[key] === 'number' && Number.isSafeInteger(raw[key]) && Number(raw[key]) >= 0 ? Number(raw[key]) : 0
    const read = number('cacheRead'), write = number('cacheWrite'), input = number('input') + read + write, output = number('output')
    // SDK placeholder usage is all zeros even if a provider omitted usage entirely.
    if (input + output === 0) return
    this.usage = { input: (this.usage?.input ?? 0) + input, output: (this.usage?.output ?? 0) + output, cacheRead: (this.usage?.cacheRead ?? 0) + read, cacheWrite: (this.usage?.cacheWrite ?? 0) + write }
  }
}
