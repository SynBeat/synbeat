import type { Plugin } from '@opencode-ai/plugin'
import { childWritePaths, SubagentWrites } from '../subagent-writes.js'
import { request } from 'node:http'

/** Complements ACP's root-only permission subscription; never grants persistent permission. */
export const SynBeatDelegation: Plugin = async ({ client }) => {
  const writes = new Map<string, SubagentWrites>()
  const tasks = new Map<string, { parentID: string; subagentId: string }>()
  async function parentOf(id: string) {
    const result = await client.session.get({ path: { id }, throwOnError: true })
    return result.data?.parentID
  }
  async function forward(parentID: string, permission: unknown, progress?: { subagentId: string; delta: string }): Promise<'once' | 'reject'> {
    return new Promise(resolve => {
      const req = request({ socketPath: process.env.SYNBEAT_OPENCODE_CHILD_SOCKET, path: '/', method: 'POST',
        headers: { authorization: process.env.SYNBEAT_OPENCODE_CHILD_TOKEN, 'content-type': 'application/json' }, timeout: 300_000 }, res => {
        let raw = ''; res.on('data', data => { raw += data; if (raw.length > 4096) req.destroy() })
        res.on('end', () => { try { resolve(res.statusCode === 200 && JSON.parse(raw).reply === 'once' ? 'once' : 'reject') } catch { resolve('reject') } })
        res.on('error', () => resolve('reject'))
      })
      req.on('error', () => resolve('reject')); req.on('timeout', () => { req.destroy(); resolve('reject') })
      req.end(JSON.stringify({ parentID, permission, ...progress }))
    })
  }
  return {
    event: async ({ event }) => {
      // The plugin's legacy SDK event union omits the current permission.asked event.
      const current = event as unknown as { type: string; properties: { id: string; sessionID: string } }
      if (current.type === 'session.idle') writes.delete(current.properties.sessionID)
      if (current.type === 'message.part.updated') {
        const part = (event as any).properties.part
        if (part.type === 'tool' && part.tool === 'task' && part.state.metadata?.sessionId) {
          if (part.state.status === 'running') tasks.set(part.state.metadata.sessionId, { parentID: part.sessionID, subagentId: part.callID })
          else tasks.delete(part.state.metadata.sessionId)
        }
      }
      if (current.type === 'message.part.delta') {
        const props = (event as any).properties
        const task = tasks.get(props.sessionID)
        if (task && props.field === 'text') await forward(task.parentID, undefined, { subagentId: task.subagentId, delta: props.delta })
      }
      if (current.type !== 'permission.asked') return
      const permission = current.properties
      const parentID = await parentOf(permission.sessionID)
      if (!parentID) return // Root approvals remain owned by native ACP.
      const reply = await parentOf(parentID) ? 'reject' : await forward(parentID, permission)
      await client.postSessionIdPermissionsPermissionId({ path: { id: permission.sessionID, permissionID: permission.id }, body: { response: reply }, throwOnError: true })
    },
    'tool.execute.before': async ({ sessionID, tool }, { args }) => {
      const parent = await parentOf(sessionID)
      const child = Boolean(parent)
      if (parent) {
        const paths = childWritePaths(tool, args, process.env.SYNBEAT_EXECUTOR_LOCAL_WORKSPACE || process.cwd(), Boolean(process.env.SYNBEAT_ACP_TOOL_SOCKET))
        if (paths !== undefined) {
          let guard = writes.get(parent)
          if (!guard) writes.set(parent, guard = new SubagentWrites())
          guard.claim(sessionID, paths)
        }
      }
      if (child && ['memory', 'manage_followup', 'send_to_agent', 'manage_team', 'manage_schedule', 'task', 'todowrite', 'question', 'task_list', 'task_cancel'].includes(tool)) throw new Error('This management tool is unavailable to child agents.')
      if (tool === 'task') {
        if (args.subagent_type !== 'synbeat-worker' || args.task_id || args.run_in_background) throw new Error('Only a new foreground SynBeat child is permitted.')
      }
    },
  }
}
