import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getRawDatabase } from '@synbeat/core'
import { createDshRemoteDriver, createOpenCodeRemoteDriver, hubOpenCodeExecutable, PiIsolatedDriver, RemoteToolClient, type RemoteToolExecutor } from '@synbeat/harness'
import type { AgentConfig, ApprovalService, RelayDispatcher, RelayTurnContext, RuntimeDriver, RuntimeSessionRef, RuntimeSubmitRequest } from '@synbeat/types'
import type { CloudSandboxService } from './cloudSandboxService.js'
import { openCloudLoopModelProxy } from './cloudLoopModelProxy.js'
import { assertRoomHubAuthorization, type RoomHubAuthorization } from './roomHubAuthorization.js'
import { roomRuntimeMemory } from './roomRuntimeMemory.js'

export function roomHubHarness(kind: string) {
  if (kind === 'pi' || kind === 'dsh') return kind
  if (kind === 'opencode' && hubOpenCodeExecutable()) return kind
  return undefined
}

type Driver = RuntimeDriver & { dispose?(): Promise<void> }
export interface RoomHubRuntimeInput {
  scope: RoomHubAuthorization
  sandbox: CloudSandboxService
  tools: Parameters<CloudSandboxService['openRoomRun']>[1]
  agent: AgentConfig
  harness: NonNullable<ReturnType<typeof roomHubHarness>>
  providerId: string
  configuredProvider: boolean
  approvals: ApprovalService
  relay?: { dispatcher: RelayDispatcher; context: RelayTurnContext }
  onModelRequest?: (elapsedMs: number) => void
}

/** Room job admission, progress and publication remain owned by the existing Hub runner. */
export async function prepareRoomHubExecution(input: RoomHubRuntimeInput) {
  const preparingAt = performance.now()
  let requestedModel = false
  const { scope } = input
  const user = assertRoomHubAuthorization(scope)
  const tools = input.sandbox.openRoomRun(scope,input.tools)
  const abort = new AbortController()
  const client = new RemoteToolClient(tools.scope,tools.deadlineAt,tools.transport)
  let workspace: string | undefined
  let driver: Driver | undefined
  let ref: RuntimeSessionRef | undefined
  let model: Awaited<ReturnType<typeof openCloudLoopModelProxy>> | undefined
  let closing: Promise<void> | undefined
  let watch: ReturnType<typeof setInterval> | undefined
  let revoked = false
  const assertActive = () => { abort.signal.throwIfAborted(); tools.assertActive() }
  const close = () => closing ??= (async () => {
    clearInterval(watch)
    abort.abort()
    const results = await Promise.allSettled([
      tools.close(),
      driver?.dispose?.() ?? (ref && driver?.closeSession?.(ref)),
      model?.close(),
    ])
    if (workspace) await rm(workspace,{recursive:true,force:true})
    for (const entry of results) if (entry.status === 'rejected') throw entry.reason
  })()
  try {
    workspace = await mkdtemp(join(tmpdir(),'synbeat-room-loop-'))
    assertActive()
    watch = setInterval(() => {
      try { assertActive() } catch { revoked = true; void close().catch(() => undefined) }
    },500)
    watch.unref()
    model = await openCloudLoopModelProxy({
      user, context:{ organizationId:scope.organizationId,userId:user.id,agentId:scope.agentId,runId:scope.runId },
      providerId:input.providerId, model:input.agent.llmModel, signal:abort.signal, assertActive,
      onModelRequest: () => {
        if (!requestedModel) { requestedModel = true; input.onModelRequest?.(Math.round(performance.now() - preparingAt)) }
      },
      // A group may use the model bound to its member Agent, even when only the Agent owner can manage that credential.
      authorizeProvider: providerId => input.configuredProvider && providerId === input.providerId && Boolean(getRawDatabase().prepare(
        'SELECT 1 FROM agents WHERE id=? AND organization_id=? AND llm_provider=?',
      ).get(scope.agentId,scope.organizationId,providerId)),
    })
    const mode = input.agent.harnessConfig.permissionMode
    const execute: RemoteToolExecutor = async (invocation, signal) => {
      assertActive()
      if (invocation.sessionId !== scope.sessionId) throw new Error('工具请求不属于当前群会话。')
      const activeSignal = signal ? AbortSignal.any([signal,abort.signal]) : abort.signal
      const operation = invocation.operation
      if(operation.operation==='mcp')throw new Error('MCP services require the SQL cloud execution environment.')
      if (!tools.readOnly && !input.tools.permissionMode && mode !== 'bypass' && operation.operation !== 'read'
        && (mode !== 'accept_edits' || operation.operation === 'command')) {
        const { approvals } = input
        if (!approvals.cancelRequest) throw new Error('群工具审批不可用。')
        const command = operation.operation === 'command'
        const timeoutMs = Math.max(1,Math.min(300_000,tools.deadlineAt - Date.now()))
        const request = await approvals.createRequest({
          sessionId:scope.sessionId, toolName:command ? 'bash' : operation.operation, toolInput:{ ...operation },
          severity:command ? 'high' : 'medium', summary:command ? `允许执行 ${operation.command.slice(0,300)}` : `允许修改 ${operation.path}`, timeoutMs,
        },scope.runId)
        const cancel = () => { void approvals.cancelRequest?.(request.id,'群执行已停止。').catch(() => undefined) }
        activeSignal.addEventListener('abort',cancel,{once:true})
        if (activeSignal.aborted) cancel()
        try {
          if (await approvals.waitForDecision(request.id,timeoutMs) !== 'approved') throw new Error('群工具操作未获批准。')
        } finally { activeSignal.removeEventListener('abort',cancel) }
        assertActive()
      }
      return client.execute(invocation.toolCallId,operation,activeSignal)
    }
    const relay = input.relay && { dispatcher: { dispatch: (_context, operation) => {
      assertActive()
      return input.relay!.dispatcher.dispatch(input.relay!.context,operation)
    } } } satisfies { dispatcher: RelayDispatcher } | undefined
    const roomTools = input.relay ? async (operation: import('@synbeat/types').RelayDispatchInput) => {
      assertActive(); assertRoomHubAuthorization(scope)
      return input.relay!.dispatcher.dispatch(input.relay!.context, operation)
    } : undefined
    const toolScope = { sessionId:scope.sessionId,runId:scope.runId,workspace,signal:abort.signal,roomTools }
    const memory = roomRuntimeMemory(scope, tools.readOnly, assertActive)
    const followup: import('@synbeat/types').RuntimeFollowupExecutor = async (invocation, signal) => {
      signal?.throwIfAborted()
      if (invocation.sessionId !== scope.sessionId || invocation.runId !== scope.runId || !roomTools) throw new Error('群跟进工具不可用。')
      const result = await roomTools({toolCallId:invocation.toolCallId,followupAction:invocation.operation,toAgentRef:'',intent:'fyi',content:''})
      if (!result.ok) throw new Error(result.error)
      return JSON.parse(result.summary || '{}')
    }
    // Pi assigns a separate worker Run id; storage identity is always the Hub Run.
    driver = input.harness === 'pi' ? new PiIsolatedDriver({remoteTools:execute,approvalService:input.approvals,relay,
      memory:(invocation,signal)=>memory({...invocation,runId:scope.runId},signal)})
      : (input.harness === 'dsh' ? createDshRemoteDriver : createOpenCodeRemoteDriver)(toolScope,execute,memory,followup)
    const config = input.agent.harnessConfig
    ref = await driver.createSession({ systemSessionId:scope.sessionId, workspace, deadlineAt:tools.deadlineAt, agentConfig:{
      ...input.agent, harnessConfig:{
        kind:input.harness, apiKey:model.apiKey, baseUrl:model.baseUrl,
        permissionMode:tools.readOnly?'explore':'request',
        maxTokens:config.maxTokens, reasoningEffort:config.reasoningEffort, modelMetadata:config.modelMetadata,
        modelSupportsImages:config.modelSupportsImages, modelSupportsReasoning:config.modelSupportsReasoning, subagentsEnabled:false,
      },
    } })
    assertActive()
    const runtime = driver, session = ref
    return {
      session, source:input.harness, dispose:close,
      submit(request: RuntimeSubmitRequest) {
        assertActive()
        const native = runtime.submit(session,{ ...request, workspace:undefined, relayContext:input.relay?.context })
        let cancelRequested = false
        const cancel = async () => {
          cancelRequested = true
          // Closing the driver and confirming removal of the tool sandbox are the durable stop boundary.
          void native.cancel().catch(() => undefined)
          await close()
        }
        const result = native.result.catch(error => ({error:error instanceof Error?error.message:'群智能体运行失败。'}))
          .then(async value => {
            await close()
            if (client.requiresReview) return {...value,error:'工具操作结果不确定，请检查群工作空间后再重试。'}
            if (revoked || cancelRequested) return {...value,error:'cancelled'}
            if (!value.error) {
              try { assertRoomHubAuthorization(scope) } catch { return {...value,error:'cancelled'} }
            }
            return value
          }).catch(() => ({error:'云端群沙箱未确认清理，工作空间仍被保护。'}))
        return { ...native, result,
          events:(async function*(){
            let terminal = false
            for await (const event of native.events) {
              if (['run.completed','run.failed','run.cancelled'].includes(event.type)) {
                terminal = true
                const outcome = await result
                if (outcome.error === 'cancelled') yield {type:'run.cancelled' as const,runId:event.runId,source:event.source,reason:'群执行权限或任务已结束。'}
                else if (outcome.error) yield {type:'run.failed' as const,runId:event.runId,source:event.source,message:outcome.error}
                else yield event
              } else yield event
            }
            if (!terminal && (await result).error === 'cancelled') yield {type:'run.cancelled' as const,runId:native.runId,source:input.harness,reason:'群执行权限或任务已结束。'}
          })(),
          cancel,
          forceTerminate:cancel,
        }
      },
    }
  } catch (error) {
    await close().catch(() => undefined)
    throw error
  }
}
