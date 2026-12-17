import { createHash } from 'node:crypto'
import { getRawDatabase, HttpError } from '@synbeat/core'
import { memoryBlocks, memoryContext, memoryEntryText, formatMemoryEntry } from '@synbeat/types'

export function selectedMemoryContent(value: string | null | undefined) {
  const entries: string[] = JSON.parse(value || '[]')
  return entries.map(formatMemoryEntry).join('\n')
}

export function validateMemorySelection(organizationId: string, agentId: string, selected: unknown, existing: string = '[]'): string {
  if (selected === undefined) return existing
  if (!Array.isArray(selected) || selected.length > 512 || selected.some(entry => typeof entry !== 'string')) throw new HttpError(422, '请选择有效的记忆条目。')
  const row = getRawDatabase().prepare('SELECT content FROM agent_memories WHERE organization_id=? AND agent_id=?').get(organizationId, agentId) as {content:string}|undefined
  const entries = memoryBlocks(memoryContext(row?.content || '')).filter(block => block.kind === 'entry').map(block => memoryEntryText(block.text))
  const granted: string[] = JSON.parse(existing)
  if (selected.some(entry => !entries.includes(entry) && !granted.includes(entry))) throw new HttpError(409, '智能体记忆已变化，请重新选择。')
  return JSON.stringify([...new Set(selected)])
}

export function roomAgentMemory(organizationId: string, roomId: string, agentId: string) {
  const row = getRawDatabase().prepare("SELECT memory_grants_json FROM team_room_members WHERE organization_id=? AND room_id=? AND subject_type='agent' AND subject_id=? AND status='active'").get(organizationId, roomId, agentId) as {memory_grants_json:string}|undefined
  if (!row) throw new HttpError(404, '智能体不在本群。')
  const content = selectedMemoryContent(row.memory_grants_json)
  return {content,version:createHash('sha256').update(content).digest('hex')}
}
