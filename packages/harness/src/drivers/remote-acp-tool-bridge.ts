import { randomUUID } from 'node:crypto'
import { bridgeError, createBridgeServer } from './bridge-http.js'
import { join } from 'node:path'
import { remoteCommandPolicy, scheduleOperation, type RuntimeScheduleExecutor, followupOperation, type RuntimeFollowupExecutor, memoryOperation, REMOTE_TOOL_MAX_CALL_BYTES, roomToolOperation, type RuntimeRoomExecutor, type RemoteToolOperation, type RuntimeMemoryExecutor } from '@synbeat/types'
import type { RemoteToolExecutor } from '../remote-tool-client.js'
import type { AcpClient, AcpClientFactoryOptions } from './acp-client.js'

function toolOperation(tool: unknown, args: Record<string, unknown>, device=false): RemoteToolOperation {
  switch (tool) {
    case 'mcp': return {operation:'mcp',action:args.action as 'servers'|'tools'|'call',...(args.serverId===undefined?{}:{serverId:args.serverId as string}),...(args.tool===undefined?{}:{tool:args.tool as string}),...(args.argumentsJson===undefined?{}:{argumentsJson:args.argumentsJson as string}),...(args.cursor===undefined?{}:{cursor:args.cursor as string})}
    case 'read': return { operation: 'read', path: args.path as string, offset: args.offset as number, limit: args.limit as number }
    case 'write': return { operation: 'write', path: args.path as string, content: args.content as string }
    case 'edit': return { operation: 'edit', path: args.path as string, edits: [{ oldText: args.old_text as string, newText: args.new_text as string }] }
    case 'bash': {
      if(!device && args.execution_scope==='computer') throw new Error('Cloud commands only support execution_scope="workspace". Omit execution_scope or use workspace. No command ran.')
      const policy=remoteCommandPolicy(device)
      if (args.timeout !== undefined && (!Number.isSafeInteger(args.timeout) || Number(args.timeout) < 1 || Number(args.timeout) > policy.maximum)) throw new Error(`Invalid command timeout. Use an integer from 1 to ${policy.maximum} seconds or omit timeout (default ${policy.defaultSeconds}). No command ran.`)
      return { operation: 'command', command: args.command as string, scope: (args.execution_scope ?? 'workspace') as 'workspace' | 'computer',
        timeoutMs: (args.timeout === undefined ? policy.defaultSeconds : Number(args.timeout)) * 1000, justification: args.justification as string }
    }
    default: throw new Error('Unsupported remote ACP tool.')
  }
}

export interface RemoteAcpToolScope {
  remoteDevice?: boolean
  sessionId: string
  runId: string
  workspace: string
  signal: AbortSignal
  roomTools?: RuntimeRoomExecutor
  schedule?: RuntimeScheduleExecutor
  releaseTurn?:()=>void
  /** Trusted host binding, captured before accepting a request body. */
  captureTurn?:()=>RemoteAcpToolScope&{execute:RemoteToolExecutor;memory:RuntimeMemoryExecutor;followup?:RuntimeFollowupExecutor}
}

/** One worker per Hub run. The local plugin submits operations only to its run's broker. */
export function remoteAcpToolClient<Options extends AcpClientFactoryOptions>(scope: RemoteAcpToolScope,
  execute: RemoteToolExecutor, memory: RuntimeMemoryExecutor, followup: RuntimeFollowupExecutor | undefined,
  launch: (options: Options, toolEnvironment: NodeJS.ProcessEnv) => Promise<AcpClient>, transport: 'socket' | 'loopback' = 'socket') {
  const socketPath = process.platform === 'win32' ? '\\\\.\\pipe\\SynBeat-acp-tools-' + randomUUID() : join(scope.workspace, 'tool.sock')
  const token = randomUUID()
  const bridge = createBridgeServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/' || request.headers.authorization !== token) {
      response.writeHead(403).end()
      return
    }
    const disconnected = new AbortController()
    let releaseTurn:(()=>void)|undefined
    response.once('close', () => disconnected.abort())
    try {
      const turn=scope.captureTurn?.()
      releaseTurn=turn?.releaseTurn
      const activeScope=turn??scope,activeExecute=turn?.execute??execute,activeMemory=turn?.memory??memory,activeFollowup=turn?.followup??followup
      const signal = AbortSignal.any([activeScope.signal, disconnected.signal])
      const chunks: Buffer[] = []
      let size = 0
      for await (const chunk of request) {
        size += chunk.length
        if (size > REMOTE_TOOL_MAX_CALL_BYTES) throw new Error('Tool request is too large.')
        chunks.push(chunk)
      }
      const { tool, callId, args } = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      if (typeof callId !== 'string' || !callId || callId.length > 256 || !args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Invalid remote ACP tool request.')
      signal.throwIfAborted()
      const invocation = { sessionId: activeScope.sessionId, runId: activeScope.runId, toolCallId: callId }
      if (tool === 'manage_schedule' && activeScope.schedule) {
        const result = await activeScope.schedule({ ...invocation, operation: scheduleOperation(args) }, signal)
        response.end(JSON.stringify(result))
        return
      }
      if (tool === 'send_to_agent' || tool === 'manage_team' || tool === 'manage_schedule') {
        if (!activeScope.roomTools) throw new Error('Room tools are unavailable in this conversation.')
        const result = await activeScope.roomTools(roomToolOperation(tool, args, callId))
        if (!result.ok) throw new Error([result.error, ...(result.roster || [])].join(' · '))
        response.end(JSON.stringify(result))
        return
      }
      if (tool === 'manage_followup' && !activeFollowup) throw new Error('Follow-up tool is unavailable.')
      const output = tool === 'manage_followup'
        ? JSON.stringify(await activeFollowup!({...invocation, operation:followupOperation(args)}, signal))
        : tool === 'memory'
        ? JSON.stringify(await activeMemory({ ...invocation, operation: memoryOperation(args) }, signal))
        : (await activeExecute({ ...invocation, operation: toolOperation(tool, args, activeScope.remoteDevice) }, signal)).output
      response.end(output)
    } catch (error) {
      bridgeError(response, 422, error instanceof Error ? error.message : 'Hub tool operation failed.')
    } finally {releaseTurn?.()}
  })
  const close = () => new Promise<void>(resolve => {
    bridge.close(() => resolve())
    bridge.closeAllConnections()
  })
  return async (options: Options): Promise<AcpClient> => {
    scope.signal.throwIfAborted()
    await new Promise<void>((resolve, reject) => {
      bridge.once('error', reject)
      const ready = () => { bridge.off('error', reject); resolve() }
      if (transport === 'loopback') bridge.listen(0, '127.0.0.1', ready)
      else bridge.listen(socketPath, ready)
    })
    try {
      scope.signal.throwIfAborted()
      const address = bridge.address()
      const endpoint = typeof address === 'object' && address ? { SYNBEAT_ACP_TOOL_URL: `http://127.0.0.1:${address.port}/` } : { SYNBEAT_ACP_TOOL_SOCKET: socketPath }
      const client = await launch({
        ...options, startupSignal: scope.signal, inheritProcessGroup: false,
        onPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
      }, { ...endpoint, SYNBEAT_DEVICE_WORKSPACE: scope.remoteDevice ? '1' : '0', SYNBEAT_ACP_TOOL_TOKEN: token, ...(scope.roomTools ? { SYNBEAT_ROOM_TOOLS: '1' } : {}), ...(scope.schedule ? {SYNBEAT_SCHEDULE_TOOL:'1'} : {}) })
      let disposing: Promise<void> | undefined
      const dispose = () => disposing ??= client.dispose().finally(close).finally(() => scope.signal.removeEventListener('abort', abort))
      const abort = () => { void dispose().catch(() => undefined) }
      scope.signal.addEventListener('abort', abort, { once: true })
      if (scope.signal.aborted) { await dispose(); scope.signal.throwIfAborted() }
      return { ...client, dispose }
    } catch (error) {
      await close()
      throw error
    }
  }
}
