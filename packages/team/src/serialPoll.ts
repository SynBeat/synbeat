/** Schedule from completion, so slow requests never accumulate behind an interval. */
export function createSerialPoll(task: () => Promise<void>, delay: number | (() => number), visible: () => boolean = () => true) {
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let pending: Promise<void> | undefined
  const refresh = (): Promise<void> => {
    if (stopped) return Promise.resolve()
    if (pending) return pending
    clearTimeout(timer)
    pending = Promise.resolve().then(() => { if (!stopped && visible()) return task() }).finally(() => {
      pending = undefined
      if (!stopped) timer = setTimeout(() => { void refresh().catch(() => undefined) }, typeof delay === 'function' ? delay() : delay)
    })
    return pending
  }
  return { refresh, stop() { stopped = true; clearTimeout(timer) } }
}
