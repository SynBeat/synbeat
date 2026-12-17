import { childWritePaths, SubagentWrites } from '../subagent-writes.js'

type Session = { id: string; header: { parentSession?: string; cwd?: string } }
type Execution = { name: string; arguments: Record<string, unknown>; agent?: { id: string; session: Session } }
export function installDshChildWrites(ctx: {
  on(event: 'session/event', callback: (session: Session, event: { type: string }) => void): unknown
  tools: { guard(check: (execution: Execution) => string | undefined): void }
}, remote: boolean) {
  const turns = new Map<string, SubagentWrites>()
  ctx.on('session/event', (session, event) => {
    if (!session.header.parentSession && (event.type === 'turn/start' || event.type === 'turn/end')) turns.delete(session.id)
  })
  ctx.tools.guard(exec => {
    const agent = exec.agent, parent = agent?.session.header.parentSession
    if (!agent || !parent) return
    try {
      const paths = childWritePaths(exec.name, exec.arguments, agent.session.header.cwd || process.cwd(), remote)
      if (paths === undefined) return
      let writes = turns.get(parent)
      if (!writes) turns.set(parent, writes = new SubagentWrites())
      writes.claim(agent.id, paths)
    } catch (error) { return error instanceof Error ? error.message : String(error) }
  })
}
