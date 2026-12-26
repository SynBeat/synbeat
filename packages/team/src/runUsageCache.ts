import type { RunUsage } from './api'

const finished = new Map<string, RunUsage>()

/** A run whose accounting is complete never reports again. A report that is
 * still partial, unknown or active is not kept and is read again next time. */
export function rememberRunUsage(id: string, usage: RunUsage) {
  if (usage.active || usage.partial || usage.unknown) return
  finished.delete(id)
  finished.set(id, usage)
  if (finished.size > 200) finished.delete(finished.keys().next().value!)
}

export function completedRunUsage(id: string): RunUsage | undefined {
  return finished.get(id)
}
