import { createHash } from 'node:crypto'
import { getRawDatabase } from '@synbeat/core'
import type { PrivateTaskSnapshot } from '@synbeat/types'

type Row = Record<string, any>

/** Child cards use the same durable tool transcript as ordinary tools. */
export function savePrivateSubagentHistory(organizationId: string, runId: string, snapshot: PrivateTaskSnapshot) {
  const db = getRawDatabase()
  for (const child of snapshot.events || []) {
    if (child.kind !== 'tool' || child.name !== 'subagent') continue
    const save = (role: string, content: string, time: number | undefined, failed: boolean) => {
      const existing = db.prepare('SELECT id FROM messages WHERE organization_id=? AND run_id=? AND role=? AND tool_call_id=?').get(organizationId, runId, role, child.id) as Row | undefined
      if (existing) db.prepare('UPDATE messages SET content=?,is_error=? WHERE id=?').run(content, Number(failed), existing.id)
      else db.prepare('INSERT INTO messages(organization_id,run_id,role,content,tool_name,tool_call_id,is_error,created_at) VALUES (?,?,?,?,?,?,?,?)')
        .run(organizationId, runId, role, content, 'subagent', child.id, Number(failed), new Date(time ?? Date.now()).toISOString())
    }
    save('toolCall', child.input, child.startedAt, false)
    if (child.state !== 'running') save('toolResult', child.result || '', child.endedAt, child.state === 'failed')
  }
}

/** Snapshots are also durable evidence: include child cards omitted from the
 * transcript, without changing stored messages or inventing successful results. */
export function projectPrivateSubagentHistory(items: Row[], tasks: Row[]): Row[] {
  const result = [...items]
  for (const task of tasks) {
    const runItems = items.filter(item => item.run_id === task.id)
    const anchor = runItems[0]
    if (!anchor) continue
    let snapshot: PrivateTaskSnapshot
    try { snapshot = JSON.parse(task.snapshot_json) } catch { continue }
    for (const child of snapshot.events || []) {
      if (child.kind !== 'tool' || child.name !== 'subagent') continue
      const ended = !['running', 'cancelling', 'queued'].includes(task.state)
      const add = (role: string, content: string, timestamp: number | undefined, failed: boolean) => {
        if (runItems.some(row => row.role === role && row.tool_call_id === child.id)) return
        const id = -parseInt(createHash('sha256').update(`${task.id}:${child.id}:${role}`).digest('hex').slice(0, 12), 16)
        result.push({ ...anchor, id, role, content, tool_name: 'subagent', tool_call_id: child.id, is_error: failed,
          created_at: timestamp ? new Date(timestamp).toISOString() : task.ended_at || anchor.created_at })
      }
      add('toolCall', child.input, child.startedAt, false)
      if (child.state !== 'running' || ended) add('toolResult', child.state === 'running'
        ? (child.result ? child.result + '\n' : '') + (task.state === 'cancelled' ? '父任务已停止，子任务已结束。' : '父任务已结束，未收到子任务完成确认。')
        : child.result || '', child.endedAt || (ended ? Date.parse(task.ended_at) : undefined), child.state !== 'completed')
    }
  }
  if (result.length === items.length) return items
  // Preserve conversation Run order, including resumed/shared histories.
  const order = new Map<string, number>()
  items.forEach(row => { if (!order.has(row.run_id)) order.set(row.run_id, order.size) })
  return result.sort((a, b) => order.get(a.run_id)! - order.get(b.run_id)! || a.created_at.localeCompare(b.created_at) || (a.role === 'toolCall' && b.role === 'toolResult' ? -1 : a.role === 'toolResult' && b.role === 'toolCall' ? 1 : 0))
}
