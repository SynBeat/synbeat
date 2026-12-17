import { editMemory, memoryOperation, MemoryOperationError, recallMemoryResult } from './memory-operations.js'
import type { AgentMemoryReceipt } from './agent-memory.js'

/** The host binds I/O to one authorized workspace. Writes compare the complete read snapshot. */
export async function spaceMemoryOperation(value: unknown, io: {
  read(): Promise<{ content: string; version: string }>
  write(content: string, expectedContent: string): Promise<void>
  version(content: string): string
  readOnly: boolean
  source: string
  signal: AbortSignal
}): Promise<AgentMemoryReceipt> {
  const operation = memoryOperation(value)
  if (operation.scope !== 'space') throw new MemoryOperationError(422, '此工具只处理空间记忆。')
  io.signal.throwIfAborted()
  const current = await io.read()
  io.signal.throwIfAborted()
  if (operation.action === 'recall') return { status: 'recalled', scope: 'space', version: current.version, ...recallMemoryResult(current.content, operation.query), message: '已读取当前空间记忆。' }
  if (io.readOnly) throw new MemoryOperationError(403, '只读会话不能修改空间记忆。')
  if (operation.expected_version !== undefined && operation.expected_version !== current.version) throw new MemoryOperationError(409, '空间记忆已变化，请重新 recall。')
  const next = editMemory(current.content, operation, io.source)
  if (new TextEncoder().encode(next).length > 128 * 1024) throw new MemoryOperationError(422, '空间记忆超过 128 KiB，请先精简。')
  if (next === current.content) return { status: 'unchanged', scope: 'space', version: current.version, message: '内容已存在。' }
  io.signal.throwIfAborted()
  await io.write(next, current.content)
  return { status: 'saved', scope: 'space', version: io.version(next), message: '已保存到当前空间记忆。' }
}
