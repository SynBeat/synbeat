import { localText } from './language'
import type { RoomAgentJob, TaskMessage } from './api'

export type RoomJobContext = {
  title: string
  request?: string
  result?: string
  resultMessageId?: string
}

/** A readable excerpt of recorded text, not a generated account of what happened. */
export function jobTextExcerpt(text: string, limit = 140): string {
  const plain = text.replace(/!?(\[([^\]]+)\])\([^)]*\)/g, '$2')
    .replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+)/gm, '')
    .replace(/`+/g, '').replace(/\*\*([^*]+)\*\*/g, '$1').replace(/\s+/g, ' ').trim()
  return plain.length > limit ? `${plain.slice(0, limit)}…` : plain
}

/** Resolve only this execution's source and exact run/Agent reply; never use a nearby reply. */
export function roomJobContext(job: RoomAgentJob, messages: TaskMessage[], workTitle?: string): RoomJobContext {
  const source = messages.find(message => message.id === job.message_id)
  const payload = source?.metadata?.content
  const request = source && ['agent_relay', 'work_delegated', 'work_assigned'].includes(String(source.metadata?.event))
    && typeof payload === 'string' && payload.trim() ? payload.trim() : source?.text.trim()
  const escapedName = job.agent_name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const withoutMention = request?.replace(new RegExp(`@${escapedName}(?=$|[\\s,，:：])`, 'gu'), '').trim()
  const firstLine = withoutMention?.split('\n').map(line => jobTextExcerpt(line, 100)).find(Boolean)
  const reply = job.run_id ? messages.filter(message => message.sender_type === 'agent'
    && message.sender_id === job.agent_id && message.metadata?.runtime_run_id === job.run_id
    && message.text.trim()).at(-1) : undefined
  return {
    title: workTitle || firstLine || localText("Task details not recorded", "任务内容未记录"),
    request: request || undefined,
    result: reply?.text.trim(),
    resultMessageId: reply?.id,
  }
}

type ToolEvent = Extract<NonNullable<RoomAgentJob['progress']['events']>[number], { kind: 'tool' }>

/** Translate known tool semantics and show the actual target; unknown tools retain their name. */
export function roomToolDescription(event: Pick<ToolEvent, 'name' | 'input'>): { action: string; target: string } {
  const name = event.name.split(/__|[./]/).at(-1)?.toLowerCase() || event.name
  if(name==='context_compaction')return {action:localText("Compact context", "压缩上下文"),target:''}
  if (name === 'memory') return { action: localText("Long-term memory", "长期记忆"), target: '' }
  let input: unknown = event.input
  for (let depth = 0; depth < 3; depth++) {
    if (typeof input === 'string') {
      try { input = JSON.parse(input) } catch { break }
    } else if (input && typeof input === 'object' && !Array.isArray(input)) {
      const record = input as Record<string, unknown>
      const wrapped = record.arguments ?? record.params ?? (Object.keys(record).length === 1 ? record.input : undefined)
      if (wrapped === undefined) break
      input = wrapped
    } else break
  }
  const record = input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : {}
  const value = (...keys: string[]) => {
    for (const key of keys) {
      const found = record[key]
      if (typeof found === 'string' && found.trim()) return found.trim()
      if (Array.isArray(found) && found.every(item => typeof item === 'string')) return found.join('、')
    }
    return ''
  }
  const path = value('path', 'file_path', 'filePath', 'filename', 'file', 'paths', 'uri')
  const raw = typeof input === 'string' ? input : event.input
  const fallback = raw.replace(/\s+/g, ' ').trim()
  if (name === 'delegate_tasks') {
    const tasks = Array.isArray(record.tasks) ? record.tasks : []
    return { action: localText("Delegate to temporary subagent", "委派临时子智能体"), target: tasks.map(task => typeof task?.label === 'string' ? task.label : '').filter(Boolean).join('、') }
  }
  if (name === 'subagent') return { action: localText("Run subtask", "执行子任务"), target: value('label', 'task') }
  if (['read', 'read_file', 'readfile', 'read_text_file', 'read_multiple_files'].includes(name)) return { action: localText("Read file", "读取文件"), target: path || fallback }
  if (['write', 'write_file', 'writefile', 'save_file'].includes(name)) return { action: localText("Write file", "写入文件"), target: path || fallback }
  if (['edit', 'edit_file', 'editfile', 'replace', 'str_replace'].includes(name)) return { action: localText("Edit file", "修改文件"), target: path || fallback }
  if (['apply_patch', 'patch'].includes(name)) {
    const patch = value('patch', 'patchText', 'patch_text') || raw
    const files = [...patch.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm)].map(match => match[1])
    return { action: localText("Apply file changes", "应用文件修改"), target: path || files.join('、') || fallback }
  }
  if (['bash', 'shell', 'exec', 'exec_command', 'run_command', 'terminal'].includes(name)) return { action: value('code') ? localText("Run script", "运行脚本") : localText("Run command", "执行命令"), target: value('command', 'cmd', 'code') || fallback }
  if (['grep', 'search', 'search_files', 'web_search', 'websearch'].includes(name)) return { action: localText("Search", "搜索"), target: [value('query', 'pattern', 'search_term', 'regex'), path].filter(Boolean).join(' · ') || fallback }
  if (['glob', 'list', 'ls', 'list_directory', 'list_files'].includes(name)) return { action: localText("Find files", "查找文件"), target: [value('pattern', 'glob'), path].filter(Boolean).join(' · ') || fallback }
  return { action: event.name, target: fallback }
}
