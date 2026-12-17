/** Apply delegation limits to the child's actual inherited tool registry. */
export const name = 'synbeat-child-tools'
export const inject = ['tools']

const blocked = new Set(['memory', 'manage_followup', 'send_to_agent', 'manage_team', 'manage_schedule', 'subagent'])
type Agent = {
  session: { header: { parentSession?: string } }
  ctx: { tools: { get(name: string, scope: Agent): unknown; restrict(filter: { deny: string[] }): unknown } }
}

export function apply(ctx: {
  on(event: 'agent/created', callback: (event: { agent: Agent }) => void): unknown
  tools: { guard(check: (execution: { name: string; agent?: Agent }) => string | undefined): unknown }
}) {
  // Creation and cold resume both emit this event after the parent preset has
  // been composed. DSH rejects restrictions naming tools absent from that preset.
  ctx.on('agent/created', ({ agent }) => {
    if (!agent.session.header.parentSession) return
    const deny = [...blocked].filter(tool => agent.ctx.tools.get(tool, agent))
    if (deny.length) agent.ctx.tools.restrict({ deny })
  })
  // Keep the boundary even if a tool is registered after the child was created.
  ctx.tools.guard(({ name, agent }) => agent?.session.header.parentSession && blocked.has(name)
    ? 'Temporary subagents cannot manage memory, follow-ups, team coordination or delegate further.' : undefined)
}
