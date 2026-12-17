import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { eq } from 'drizzle-orm'
import { getDatabase, HttpError, teamRoomMemoryProposals } from '@synbeat/core'
import { AGENT_MEMORY_INSTRUCTIONS, editMemory, memoryOperation, recallMemoryResult, type AgentMemoryReceipt, type RuntimeMemoryExecutor } from '@synbeat/types'
import { workspaceDir } from '../workspacePaths.js'
import { resolveWorkspacePath } from '../routes/workspace.js'
import { assertRoomHubAuthorization, type RoomHubAuthorization } from './roomHubAuthorization.js'
import { roomAgentMemory } from './roomMemoryGrants.js'

export const DEFAULT_ROOM_MEMORY = '# 空间记忆\n\n> 每次会话开始时自动注入给本空间的智能体。\n\n## 目标与背景\n\n## 约定与偏好\n\n## 沉淀的事实\n'
const hash = (text: string) => createHash('sha256').update(text).digest('hex')
export function readRoomSpaceMemory(workspaceId: string) {
  const path = resolveWorkspacePath(workspaceDir(workspaceId), 'AGENTS.md')
  const content = existsSync(path) ? readFileSync(path, 'utf8') : DEFAULT_ROOM_MEMORY
  if (Buffer.byteLength(content) > 128 * 1024) throw new HttpError(422, '空间记忆超过 128 KiB，请先精简。')
  return { content, version: hash(content) }
}
export function roomSpaceMemoryPrompt(workspaceId: string) {
  const memory = readRoomSpaceMemory(workspaceId)
  return AGENT_MEMORY_INSTRUCTIONS + `\nCurrent shared space memory (version ${memory.version}, replaces older snapshots):\n<space_memory>\n${recallMemoryResult(memory.content).content.replace(/<\/space_memory>/gi, '&lt;/space_memory&gt;')}\n</space_memory>\nUse memory(scope="space") for the shared knowledge shown in this group's space memory panel. The host binds the tool to this group's shared space. Edits create a proposal for human review; pending proposals are not active memory.\n`
}

export function roomRuntimeMemory(scope: RoomHubAuthorization, readOnly: boolean, validate: () => void): RuntimeMemoryExecutor {
  return async (input, signal): Promise<AgentMemoryReceipt> => {
    signal?.throwIfAborted(); validate()
    const user = assertRoomHubAuthorization(scope)
    if (input.sessionId !== scope.sessionId || input.runId !== scope.runId) throw new HttpError(403, '记忆调用不属于当前群执行。')
    const operation = memoryOperation(input.operation)
    if (operation.scope === 'agent') {
      if (operation.action !== 'recall') throw new HttpError(403, '群会话不能修改智能体私人记忆，请使用空间记忆。')
      const memory = roomAgentMemory(scope.organizationId, scope.roomId, scope.agentId)
      return {status:'recalled',scope:'agent',version:memory.version,...recallMemoryResult(memory.content,operation.query),message:'已读取本群获授权的智能体记忆条目。'}
    }
    const current = readRoomSpaceMemory(scope.workspaceId)
    if (operation.action === 'recall') return {status:'recalled',scope:'space',version:current.version,...recallMemoryResult(current.content,operation.query),message:'已读取当前共享空间记忆。'}
    if (readOnly) throw new HttpError(403, '只读执行不能提出记忆修改。')
    if (!input.toolCallId || input.toolCallId.length > 256) throw new HttpError(422, '记忆调用标识无效。')
    // Stable proposal identity prevents retries from producing duplicate reviews.
    const id = hash(JSON.stringify([scope.runId, input.toolCallId]))
    const digest = hash(JSON.stringify(operation))
    const db = getDatabase()
    return db.transaction(tx => {
      signal?.throwIfAborted(); validate(); assertRoomHubAuthorization(scope)
      const existing = tx.select().from(teamRoomMemoryProposals).where(eq(teamRoomMemoryProposals.id, id)).get()
      if (existing && existing.generatorLabel !== digest) throw new HttpError(409, '记忆调用标识不能改写。')
      if (!existing) {
        if (operation.expected_version !== undefined && operation.expected_version !== current.version) throw new HttpError(409, '空间记忆已变化，请重新 recall。')
        const content = editMemory(current.content, operation, `run:${scope.runId}`)
        if (content === current.content) return {status:'unchanged',scope:'space',version:current.version,message:'空间记忆无需修改。'}
        if (Buffer.byteLength(content) > 128 * 1024) throw new HttpError(422, '空间记忆超过 128 KiB，请先精简。')
        const now = new Date().toISOString()
        tx.insert(teamRoomMemoryProposals).values({id,organizationId:scope.organizationId,roomId:scope.roomId,workspaceId:scope.workspaceId,status:'draft',generationMode:'manual',generatorLabel:digest,
          sourceFromSequence:0,sourceToSequence:0,sourceMessageIdsJson:'[]',baseContent:current.content,baseSha256:current.version,proposedContent:content,
          createdByUserId:user.id,createdBy:user.username,createdAt:now,updatedAt:now}).run()
      }
      return {status:'pending_review',scope:'space',version:current.version,proposal_id:id,message:'已提出共享空间记忆修改，请群管理员在空间记忆中审核；尚未生效。'}
    })
  }
}
