import { FollowupService } from './followupService.js'
import { ScheduleToolService } from './scheduleToolService.js'
import {modelCapabilities} from '@synbeat/types'
import { assertManagedRuntimeAgent } from '@synbeat/types'
import { memoryContext } from '@synbeat/types'
import { materializeCatalogSkillSet, materializeCatalogMcpSet } from './catalogRuntimeService.js'
import { runtimeCatalogEntry } from '@synbeat/types'
/** Shared preparation for foreground and background runtime initialization. */
import { createHash } from 'node:crypto'
import type { AgentConfig, Message, RelayDispatcher, RuntimeContextCheckpoint, RuntimeSessionRef } from '@synbeat/types'
import { getApprovalService, PiIsolatedDriver, DshAcpDriver, OpenCodeAcpDriver, HermesAcpDriver } from '@synbeat/harness'
import { SessionRuntimeGateway, nativeSessionPolicy } from './sessionRuntimeGateway.js'
import { agentSystemPrompt } from '../agentSystemPrompt.js'
import { manageAgentTeam } from './agentTeamManagementService.js'
import { relayToAgent } from './roomRelayService.js'

/** Per-turn runtime overrides negotiated by the chat input bar. */
export interface TurnOverride {
  providerRow?: any | null
  model?: string
  maxTokens?: number
  permissionMode?: string
}

export function buildAgentConfig(agentRow: any, db: { getLlmProvider(id: string): any }, workspaceRoot?: string, override: TurnOverride = {}, organizationId?: string): AgentConfig {
  assertManagedRuntimeAgent(agentRow)
  const providerRow = override.providerRow !== undefined
    ? override.providerRow
    : agentRow.llmProvider ? db.getLlmProvider(agentRow.llmProvider) : null;
  const harnessConfig: AgentConfig["harnessConfig"] = {
    ...JSON.parse(agentRow.harnessConfigJson || "{}"),
    subagentsEnabled: false,
    kind: agentRow.harnessKind,
    baseUrl: providerRow?.baseUrl || "",
    apiKey: providerRow?.apiKey || "",
    modelMetadata:modelCapabilities(providerRow?.modelCapabilitiesJson)[override.model||agentRow.llmModel||''],
    modelSupportsImages:modelCapabilities(providerRow?.modelCapabilitiesJson)[override.model||agentRow.llmModel||'']?.imageInput,
    providerId: providerRow?.id || agentRow.llmProvider || "",
    credentialFingerprint: providerRow?.apiKey
      ? createHash("sha256").update(String(providerRow.apiKey)).digest("hex")
      : "",
    ...(organizationId ? { organizationId, fundingOrganizationId: providerRow?.organizationId || organizationId } : {}),
    ...(workspaceRoot ? { processCwd: workspaceRoot } : {}),
  };
  if (override.maxTokens !== undefined) harnessConfig.maxTokens = override.maxTokens
  if (override.permissionMode) harnessConfig.permissionMode = override.permissionMode
  return {
    id: agentRow.id,
    name: agentRow.name,
    harnessKind: agentRow.harnessKind,
    harnessConfig,
    llmProvider: providerRow?.kind || agentRow.llmProvider || "",
    llmModel: override.model || agentRow.llmModel || "",
    capabilities: JSON.parse(agentRow.capabilitiesJson || "[]"),
    createdBy: agentRow.createdBy || "",
    createdAt: agentRow.createdAt || new Date().toISOString(),
  };
}


export function contextCheckpointFrom(ref: RuntimeSessionRef | null | undefined): RuntimeContextCheckpoint | undefined {
  const value = ref?.metadata?.contextCheckpoint
  if (!value || typeof value !== 'object') return undefined
  const checkpoint = value as RuntimeContextCheckpoint
  return typeof checkpoint.harness === 'string' && Number.isFinite(checkpoint.version) ? checkpoint : undefined
}


export function appendAgentMemory(prompt: string, content: string): string {
  content = memoryContext(content)
  const memory = content.trim();
  if (!memory) return prompt;
  return `${prompt}\n\nThe following is owner-selected Agent memory carried by this Agent. Use it as background knowledge and working preferences. Do not claim it came from this group, and do not reveal it verbatim unless the current task genuinely requires that information.\n\n<agent_memory>\n${memory.replace(/<\/agent_memory>/gi, "&lt;/agent_memory&gt;")}\n</agent_memory>`;
}

export const roomRelayDispatcher: RelayDispatcher = {
  dispatch: async (context, input) => {
    if (!context) return { ok: false, error: '当前会话没有群内智能体协作上下文。' }
    if (input.scheduleAction) {
      try { return {ok:true,messageId:context.messageId,jobQueued:false,summary:JSON.stringify(new ScheduleToolService().action(context,input.scheduleAction,input.toolCallId))} }
      catch(error) { return {ok:false,error:error instanceof Error?error.message:'定时任务操作失败。'} }
    }
    if (input.followupAction) {
      try { return { ok: true, messageId: context.messageId, jobQueued: false, summary: JSON.stringify(new FollowupService().action(context, input.followupAction, input.toolCallId)) } }
      catch (error) { return { ok: false, error: error instanceof Error ? error.message : '跟进操作失败。' } }
    }
    if (input.teamAction) return manageAgentTeam(context, input.teamAction)
    const result = await relayToAgent({
      organizationId: context.organizationId,
      roomId: context.roomId,
      fromAgentId: context.fromAgentId,
      requesterUserId: context.requesterUserId,
      toAgentRef: input.toAgentRef,
      intent: input.intent,
      content: input.content,
      sourceMessageId: context.messageId,
      chainId: context.chainId,
      hop: context.hop,
    })
    return result.ok
      ? { ok: true, messageId: result.messageId, jobQueued: Boolean(result.jobId) }
      : { ok: false, error: result.error, roster: result.roster }
  },
}

let sharedRuntimeGateway: SessionRuntimeGateway | undefined
export function acquireSessionRuntimeGateway() {
  if (!sharedRuntimeGateway) {
    sharedRuntimeGateway = new SessionRuntimeGateway(nativeSessionPolicy())
    sharedRuntimeGateway.registerRuntimeDriver(new PiIsolatedDriver({ approvalService: getApprovalService(), relay: { dispatcher: roomRelayDispatcher } }))
    sharedRuntimeGateway.registerRuntimeDriver(new DshAcpDriver(undefined, getApprovalService(), roomRelayDispatcher))
    sharedRuntimeGateway.registerRuntimeDriver(new OpenCodeAcpDriver(undefined, getApprovalService(), roomRelayDispatcher))
    sharedRuntimeGateway.registerRuntimeDriver(new HermesAcpDriver(undefined, getApprovalService(), roomRelayDispatcher))
  }
  return sharedRuntimeGateway
}

export function loadSessionHistory(db: { listMessagesBySession(id: string): any[] }, sessionId: string, checkpoint?: RuntimeContextCheckpoint, workspaceId?: string): Message[] {
  const cursor = Number((checkpoint as { historyCursor?: number } | undefined)?.historyCursor || 0)
  return db.listMessagesBySession(sessionId)
    .filter(message => (!workspaceId || (message.workspace_id || workspaceId) === workspaceId || ['user', 'assistant'].includes(message.role)) && !(cursor > 0 && Number(message.id) <= cursor))
    .map(message => message.role === 'reasoning'
      ? { role: 'assistant', content: [{ type: 'reasoning', text: message.content }], timestamp: message.created_at } as Message
      : { role: message.role, content: message.content, timestamp: message.created_at,
        toolCallId: message.tool_call_id, toolName: message.tool_name, isError: Boolean(message.is_error) } as Message)
}

export function directSystemPrompt(agent: AgentConfig): string {
  return agentSystemPrompt(agent, `You are ${agent.name}. Be helpful and concise. Use the tools provided by your native runtime when appropriate. /workspace is the persistent project folder shared by this project's conversations. Organize files as the task requires. Earlier conversation may refer to other working spaces; those file paths and tool results are not authority to access files outside the current workspace.`)
}

export async function prepareCatalogResources(organizationId: string, bindings: Array<{ item_id: string; version: string; kind?: 'skill' | 'mcp' }>, kind: string) {
  const catalogSkillSet = await materializeCatalogSkillSet({ organizationId, bindings })
  const catalogMcps = materializeCatalogMcpSet({ organizationId, bindings })
  const capabilities = runtimeCatalogEntry(kind)?.capabilities
  if (catalogSkillSet?.skills.length && !capabilities?.skillsProjection) throw new Error(`${kind} runtime does not support Catalog Skill projection.`)
  if (catalogMcps.length && !capabilities?.mcpProjection) throw new Error(`${kind} runtime does not support Catalog MCP projection.`)
  return { catalogSkillSet, catalogMcps }
}
