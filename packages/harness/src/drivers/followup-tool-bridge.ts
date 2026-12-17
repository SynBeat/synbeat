import { randomUUID } from 'node:crypto'
import { bridgeError, createBridgeServer } from './bridge-http.js'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { followupOperation, roomToolOperation, type RuntimeRoomExecutor, type FollowupAction } from '@synbeat/types'

/** A private socket per ACP worker. The callback resolves live host context, never model identities. */
export async function followupToolBridge(execute: (id: string, operation: FollowupAction) => Promise<unknown>, roomTools?: RuntimeRoomExecutor) {
  const directory = await mkdtemp(join(tmpdir(), 'ax-followup-'))
  const socket = process.platform === 'win32' ? '\\\\.\\pipe\\SynBeat-followup-' + randomUUID() : join(directory, 'tool.sock')
  const token = randomUUID()
  const server = createBridgeServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/' || request.headers.authorization !== token) { response.writeHead(403).end(); return }
    try {
      const chunks: Buffer[] = []; let size = 0
      for await (const chunk of request) { size += chunk.length; if (size > 32768) throw new Error('Follow-up request too large.'); chunks.push(Buffer.from(chunk)) }
      const {callId, input, tool} = JSON.parse(Buffer.concat(chunks).toString())
      if (typeof callId !== 'string' || !callId || callId.length > 256) throw new Error('Invalid follow-up call id.')
      if (tool && !roomTools) throw new Error('Room tools are unavailable.')
      const result = tool ? await roomTools!(roomToolOperation(tool, input, callId)) : await execute(callId, followupOperation(input))
      if (tool && result && typeof result === 'object' && 'ok' in result && !result.ok) throw new Error(JSON.stringify(result))
      const body = JSON.stringify(result)
      response.writeHead(200, {'Content-Type':'application/json'}).end(body)
    } catch (error) { bridgeError(response, 422, JSON.stringify({error:error instanceof Error ? error.message : 'Follow-up failed.'}), true) }
  })
  try { await new Promise<void>((resolve,reject) => { server.once('error',reject); server.listen(socket,resolve) }) }
  catch (error) { await rm(directory,{recursive:true,force:true}); throw error }
  return {
    env: { SYNBEAT_FOLLOWUP_SOCKET: socket, SYNBEAT_FOLLOWUP_TOKEN: token },
    close: async () => { await new Promise<void>(resolve=>{server.close(()=>resolve());server.closeAllConnections()}); await rm(directory,{recursive:true,force:true}) },
  }
}
