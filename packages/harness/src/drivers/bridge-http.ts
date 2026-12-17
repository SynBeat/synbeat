import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'

// Node's HTTP server does not await a request listener's returned promise.
// Keep even cleanup failures and disconnected clients inside this request.
export function createBridgeServer(handle: (req: IncomingMessage, res: ServerResponse) => Promise<void>) {
  return createServer((req, res) => {
    res.once('error', () => res.destroy())
    void handle(req, res).catch(() => {
      if (!res.destroyed && !res.writableEnded) res.destroy()
    })
  })
}

export function bridgeError(res: ServerResponse, status: number, body: string, json = false) {
  if (res.destroyed || res.writableEnded) return
  if (res.headersSent) {
    res.destroy()
    return
  }
  if (json) res.setHeader('Content-Type', 'application/json')
  res.writeHead(status).end(body)
}
