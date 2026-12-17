import { expect, it, vi } from 'vitest'
import { apply } from './dsh-child-tools.js'

it.each([
  ['read', 'write', 'subagent'],
  ['read', 'write', 'memory', 'manage_followup', 'subagent'],
  ['read', 'write', 'memory', 'manage_followup', 'manage_schedule', 'subagent'],
  ['read', 'write', 'memory', 'manage_followup', 'manage_schedule', 'send_to_agent', 'manage_team', 'subagent'],
])('restricts only inherited tools present in the child registry (%j)', (...names: string[]) => {
  let created!: Parameters<Parameters<typeof apply>[0]['on']>[1]
  let guard!: Parameters<Parameters<typeof apply>[0]['tools']['guard']>[0]
  apply({ on: (_, callback) => { created = callback }, tools: { guard: callback => { guard = callback } } })
  const visible = new Set(names)
  const restrict = vi.fn(({ deny }: { deny: string[] }) => {
    for (const name of deny) {
      if (!visible.has(name)) throw new Error('Unknown tool: ' + name)
      visible.delete(name)
    }
  })
  const child = { session: { header: { parentSession: 'parent' } }, ctx: { tools: { get: (name: string) => visible.has(name), restrict } } }
  const parent = { ...child, session: { header: {} } }
  created({ agent: parent })
  expect(restrict).not.toHaveBeenCalled()
  created({ agent: child })
  expect([...visible]).toEqual(['read', 'write'])
  // Cold resume can deliver a child whose inherited tools are already hidden.
  created({ agent: child })
  expect(restrict).toHaveBeenCalledTimes(1)
  expect(guard({ name: 'write', agent: child })).toBeUndefined()
  for (const name of ['memory', 'manage_followup', 'manage_schedule', 'send_to_agent', 'manage_team', 'subagent']) {
    expect(guard({ name, agent: parent })).toBeUndefined()
    expect(guard({ name, agent: child })).toContain('Temporary subagents')
  }
})
