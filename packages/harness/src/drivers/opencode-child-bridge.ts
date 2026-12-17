import { bridgeError, createBridgeServer } from './bridge-http.js'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, chmod } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AcpClientFactoryOptions, AcpClient } from './acp-client.js'

/** Native ACP ignores permission events from sessions it did not create.
 * Only the trusted plugin may route a native child's request to an active parent. */
export async function openOpenCodeChildBridge(options: AcpClientFactoryOptions) {
  const directory = await mkdtemp(join(tmpdir(), 'ax-oc-'))
  const path = process.platform === 'win32' ? `\\\\.\\pipe\\ax-oc-${randomUUID()}` : join(directory, 'child.sock')
  const token = randomUUID(), active = new Map<string, symbol>()
  const server = createBridgeServer(async (req, res) => {
    try {
      if (req.method !== 'POST' || req.url !== '/' || req.headers.authorization !== token) throw new Error('Unauthorized child bridge')
      let size = 0; const chunks: Buffer[] = []
      for await (const chunk of req) { size += chunk.length; if (size > 1024 * 1024) throw new Error('Child request too large'); chunks.push(chunk) }
      const { parentID, permission, subagentId, delta } = JSON.parse(Buffer.concat(chunks).toString())
      const turn = active.get(parentID)
      if (!turn) throw new Error('No active parent authority')
      if (typeof subagentId === 'string' && typeof delta === 'string') {
        await options.onUpdate({ sessionId: parentID, update: { sessionUpdate: 'tool_call_update', toolCallId: subagentId, status: 'in_progress', _meta: { 'synbeat/childText': delta } } })
        res.writeHead(200).end('{}'); return
      }
      if (!permission || typeof permission.id !== 'string' || typeof permission.permission !== 'string') throw new Error('No active parent authority')
      const result = await options.onPermission({ sessionId: parentID,
        toolCall: { toolCallId: `child:${permission.id}`, title: `子任务：${permission.permission}`, name: permission.permission,
          kind: permission.permission === 'edit' ? 'edit' : permission.permission === 'bash' ? 'execute' : 'other',
          rawInput: { ...permission.metadata, patterns: permission.patterns, childSessionId: permission.sessionID } },
        options: [{ optionId: 'once', kind: 'allow_once', name: 'Allow once' }, { optionId: 'reject', kind: 'reject_once', name: 'Reject' }],
      })
      const reply = active.get(parentID) === turn && result.outcome.outcome === 'selected' && result.outcome.optionId === 'once' ? 'once' : 'reject'
      const body = JSON.stringify({ reply })
      res.writeHead(200, { 'content-type': 'application/json' }).end(body)
    } catch { bridgeError(res, 403, JSON.stringify({ reply: 'reject' })) }
  })
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(path, () => { server.off('error', reject); resolve() }) })
  if (process.platform !== 'win32') await chmod(path, 0o600)
  const close = async () => { active.clear(); await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections() }); await rm(directory, { recursive: true, force: true }) }
  return {
    env: { SYNBEAT_OPENCODE_CHILD_SOCKET: path, SYNBEAT_OPENCODE_CHILD_TOKEN: token }, close,
    wrap(client: AcpClient): AcpClient { return { ...client,
      async prompt(params) { active.set(params.sessionId, Symbol('turn')); try { return await client.prompt(params) } finally { active.delete(params.sessionId) } },
      async cancel(params) { active.delete(params.sessionId); await client.cancel(params) },
      async closeSession(params) { active.delete(params.sessionId); return client.closeSession(params) },
      async dispose() { try { await client.dispose() } finally { await close() } },
    } },
  }
}
