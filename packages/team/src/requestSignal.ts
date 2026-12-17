import { localText } from './language'
/** Combine caller cancellation and a deadline without newer AbortSignal statics. */
export function createRequestSignal(timeoutMs?: number, parent?: AbortSignal) {
  if (timeoutMs === undefined) return { signal: parent, get timedOut() { return false }, dispose() {} }
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined, timedOut = false
  const dispose = () => {
    if (timer !== undefined) clearTimeout(timer)
    parent?.removeEventListener('abort', cancel)
  }
  const cancel = () => { dispose(); controller.abort(parent?.reason) }
  if (parent?.aborted) cancel()
  else {
    parent?.addEventListener('abort', cancel, { once: true })
    timer = setTimeout(() => {
      timedOut = true
      dispose()
      controller.abort(new DOMException(localText("Connection timed out", "连接超时"), 'TimeoutError'))
    }, timeoutMs)
  }
  return { signal: controller.signal, get timedOut() { return timedOut }, dispose }
}
