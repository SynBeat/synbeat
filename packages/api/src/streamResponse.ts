import type { ServerResponse } from 'node:http'

/** Disconnecting a viewer cancels its reader, never the underlying Agent run. */
export async function pipeResponseBody(body: ReadableStream<Uint8Array>, res: ServerResponse) {
  const reader = body.getReader()
  const onClose = () => { void reader.cancel().catch(() => undefined) }
  res.once('close', onClose)
  try {
    while (!res.destroyed) {
      const { done, value } = await reader.read()
      if (done || res.destroyed) break
      if (!res.write(Buffer.from(value))) {
        await new Promise<void>(resolve => {
          const finish = () => {
            res.off('drain', finish)
            res.off('close', finish)
            resolve()
          }
          res.once('drain', finish)
          res.once('close', finish)
          if (res.destroyed) finish()
        })
      }
    }
  } finally {
    res.off('close', onClose)
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
    if (!res.writableEnded && !res.destroyed) res.end()
  }
}
