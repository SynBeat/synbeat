import type { RuntimeSessionRef, RuntimeSessionRequest, RuntimeSubmitHandle, RuntimeSubmitRequest } from '@synbeat/types'
import type { RuntimeGateway } from '@synbeat/harness'
import { createNodeRuntimeHandle } from './nodeRuntimeHandle.js'
import { createSandboxRuntimeHandle } from './sandboxRuntimeHandle.js'
import { assertServerNativeExecutionAllowed } from '../config.js'
import { HttpError } from '@synbeat/core'
import { isOfficialModelProvider } from './officialModelService.js'
import { prepareRoomHubExecution, type RoomHubRuntimeInput } from './roomHubRuntime.js'

type SandboxExecution = Parameters<typeof createSandboxRuntimeHandle>[0]

/** Trusted, authorized execution inputs. Never deserialize this plan from a client request. */
export type AgentExecutionTarget = {
  kind: 'server-sandbox'
  execution: Omit<SandboxExecution, 'submit'>
} | {
  kind: 'room-hub-loop'
  execution: RoomHubRuntimeInput
} | {
  kind: 'desktop-node'
  execution: Parameters<typeof createNodeRuntimeHandle>[0]
} | {
  /** Existing development runtime path; not an isolated desktop execution node. */
  kind: 'server-native'
  gateway: Pick<RuntimeGateway, 'createSession' | 'getDescriptor' | 'submit'>
  sessionRequest: RuntimeSessionRequest
  persistSession: (session: RuntimeSessionRef) => void
}

export interface PreparedAgentExecution {
  session: RuntimeSessionRef
  source: string
  dispose?(): Promise<void>
  /** SQL runner confirms durable publication before a runtime may become idle. */
  finalize?(published:boolean,reference?:string):Promise<void>
  submit(request: RuntimeSubmitRequest): RuntimeSubmitHandle
}

/**
 * Shared launch boundary for private and group sessions. Context, grants and
 * policy are resolved by the caller; chat scope is deliberately not a backend.
 * Preparation does not submit a turn: the caller must recheck durable Run state
 * after adapter initialization, before invoking submit.
 */
export async function prepareAgentExecution(
  target: AgentExecutionTarget,
  sandboxHandle: typeof createSandboxRuntimeHandle = createSandboxRuntimeHandle,
): Promise<PreparedAgentExecution> {
  switch (target.kind) {
    case 'room-hub-loop': return prepareRoomHubExecution(target.execution)
    case 'desktop-node': {
      const { envelope } = target.execution
      return { session: { type: envelope.grant.payload.harness, id: envelope.grant.payload.systemSessionId }, source: 'desktop',
        submit: request => createNodeRuntimeHandle({ ...target.execution, envelope: { ...envelope, submit: { type: 'submit', query: request.query, systemPrompt: request.systemPrompt || '', history: request.history || [], contextCheckpoint: request.contextCheckpoint, relayContext: request.relayContext } } }) }
    }
    case 'server-sandbox': {
      const execution = target.execution
      return {
        session: { type: 'sandbox', id: execution.spec.grant.payload.systemSessionId, metadata: { runId: execution.runId } },
        source: 'sandbox',
        submit: request => sandboxHandle({
          ...execution,
          submit: {
            type: 'submit', query: request.query, systemPrompt: request.systemPrompt || '',
            history: request.history || [], contextCheckpoint: request.contextCheckpoint,
            ...(request.relayContext ? { relayContext: request.relayContext } : {}),
          },
        }),
      }
    }
    case 'server-native': {
      assertServerNativeExecutionAllowed()
      const config = target.sessionRequest.agentConfig.harnessConfig
      if (config?.fundingOrganizationId && config.fundingOrganizationId !== config.organizationId) {
        throw new HttpError(409, '组织共享模型需要通过用量网关运行，请选择云端沙箱或已授权的桌面环境。')
      }
      if (config?.organizationId && config.providerId && isOfficialModelProvider(String(config.organizationId), String(config.providerId))) throw new HttpError(409, '内测模型需要经过用量网关，请使用云端沙箱或已授权的桌面环境。')
      const previous = target.sessionRequest.runtimeSession
      if (!previous?.type || !previous.id) throw new Error('Invalid runtime session')
      const session = await target.gateway.createSession(target.sessionRequest)
      if (JSON.stringify(session) !== JSON.stringify(previous)) target.persistSession(session)
      return {
        session,
        source: target.gateway.getDescriptor(session.type).id,
        submit: request => {
          assertServerNativeExecutionAllowed()
          return target.gateway.submit(session, request)
        },
      }
    }
    default:
      // Reject unknown/unimplemented targets at runtime too. Never fall back to
      // server execution for a task intended to access a local directory.
      throw new Error('Unsupported execution target')
  }
}
