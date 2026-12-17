import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import { agents, closeDatabase, getDatabase, initDatabase, memberships, teamRoomAgentJobs, teamRoomMembers, teamRoomMessages, teamRooms, users, workspaces } from '@synbeat/core'
import { sweepRoomAgentJobs } from '../roomAgentRunner.js'
import { MAX_RELAY_HOP, relayToAgent, roomRelayGrantScope } from './roomRelayService.js'

const now = '2026-09-25T00:00:00.000Z'

type HarnessKind = 'pi' | 'dsh' | 'opencode' | 'hermes'

function seed(extraAgent: { id: string; name: string; harnessKind: HarnessKind } | null = null, senderHarnessKind: HarnessKind = 'pi') {
  const db = getDatabase()
  db.insert(users).values([
    { id: 1, publicId: 'user-alice', username: 'alice', role: 'user', status: 'active', passwordHash: 'x', createdAt: now },
    { id: 2, publicId: 'user-bob', username: 'bob', role: 'user', status: 'active', passwordHash: 'x', createdAt: now },
  ]).run()
  db.insert(memberships).values([
    { id: 'm1', organizationId: 'org-a', userId: 1, role: 'member', status: 'active', createdAt: now },
    { id: 'm2', organizationId: 'org-a', userId: 2, role: 'member', status: 'active', createdAt: now },
  ]).run()
  db.insert(workspaces).values({ id: 'ws-a', organizationId: 'org-a', slug: 'a', name: 'A', kind: 'project', visibility: 'organization', status: 'active', createdBy: 'alice', createdAt: now, updatedAt: now }).run()
  db.insert(agents).values([
    { id: 'agent-a', organizationId: 'org-a', name: 'Aero', harnessKind: senderHarnessKind, harnessConfigJson: '{}', llmProvider: null, llmModel: '', capabilitiesJson: '[]', createdBy: 'alice', createdAt: now, updatedAt: now },
    ...(extraAgent ? [{ id: extraAgent.id, organizationId: 'org-a', name: extraAgent.name, harnessKind: extraAgent.harnessKind, harnessConfigJson: '{}', llmProvider: null, llmModel: '', capabilitiesJson: '[]', createdBy: 'alice', createdAt: now, updatedAt: now }] : []),
  ] as Array<typeof agents.$inferInsert>).run()
  db.insert(teamRooms).values({ id: 'room-a', organizationId: 'org-a', workspaceId: 'ws-a', name: 'R', description: '', agentRelayEnabled: 1, status: 'active', createdByUserId: 1, createdBy: 'alice', createdAt: now, updatedAt: now }).run()
  db.insert(teamRoomMembers).values([
    { id: 'owner', organizationId: 'org-a', roomId: 'room-a', subjectType: 'user', subjectId: '1', role: 'owner', status: 'active', addedByUserId: 1, addedBy: 'alice', joinedAt: now, updatedAt: now },
    { id: 'agent-a', organizationId: 'org-a', roomId: 'room-a', subjectType: 'agent', subjectId: 'agent-a', role: 'member', status: 'active', addedByUserId: 1, addedBy: 'alice', joinedAt: now, updatedAt: now },
    ...(extraAgent ? [{ id: `agent-${extraAgent.id}`, organizationId: 'org-a', roomId: 'room-a', subjectType: 'agent', subjectId: extraAgent.id, role: 'member', status: 'active', addedByUserId: 1, addedBy: 'alice', joinedAt: now, updatedAt: now }] : []),
  ] as Array<typeof teamRoomMembers.$inferInsert>).run()
  db.insert(teamRoomMessages).values({ id: 'msg-1', organizationId: 'org-a', roomId: 'room-a', sequence: 1, senderType: 'human', senderId: 'alice', body: '原始任务消息。', threadKey: 'general', metadataJson: '{}', createdAt: now }).run()
}

const baseInput = {
  organizationId: 'org-a', roomId: 'room-a', fromAgentId: 'agent-a' as string | null,
  requesterUserId: 1, toAgentRef: 'Bolt', intent: 'request' as const,
  content: '请接手第二步的数据核对。', sourceMessageId: 'msg-1', chainId: 'msg-1', hop: 0,
}

describe('roomRelayService', () => {
  beforeEach(async () => { await initDatabase(':memory:') })
  afterEach(() => { vi.unstubAllEnvs(); closeDatabase() })

  it.each([true, false])('starts a recipient while the sender is still running (run ID already received: %s)', async (hasRunId) => {
    vi.stubEnv('SYNBEAT_ALLOW_UNSAFE_LOCAL_RUNTIME', 'true')
    seed({ id: 'agent-b', name: 'Bolt', harnessKind: 'pi' })
    const db = getDatabase()
    db.insert(teamRoomAgentJobs).values({
      id: 'sender-job', organizationId: 'org-a', roomId: 'room-a', messageId: 'msg-1', agentId: 'agent-a',
      requestedByUserId: 1, status: 'running', runId: hasRunId ? 'sender-run' : null, chainId: 'msg-1', hop: 0,
      createdAt: new Date().toISOString(), leaseExpiresAt: '2099-01-01T00:00:00.000Z',
    }).run()
    const result = await relayToAgent(baseInput)
    if (!result.ok || !result.jobId) throw new Error('expected relay job')
    const relay = JSON.parse(db.select().from(teamRoomMessages).where(eq(teamRoomMessages.id, result.messageId)).get()!.metadataJson)
    expect(relay).toMatchObject({ source_job_id: 'sender-job', source_run_id: hasRunId ? 'sender-run' : null })
    expect(db.select().from(teamRoomAgentJobs).where(eq(teamRoomAgentJobs.id, 'sender-job')).get()?.status).toBe('running')
    const resumed = await sweepRoomAgentJobs({ fetchImpl: vi.fn(async () => new Response('unavailable', { status: 403 })) as typeof globalThis.fetch })
    expect(resumed.claimed).toBe(1)
    await Promise.all(resumed.settled)
  })

  it('keeps a committed relay runnable if the sender ends without publishing its turn', async () => {
    vi.stubEnv('SYNBEAT_ALLOW_UNSAFE_LOCAL_RUNTIME', 'true')
    seed({ id: 'agent-b', name: 'Bolt', harnessKind: 'pi' })
    const db = getDatabase()
    db.insert(teamRoomAgentJobs).values({ id: 'sender-job', organizationId: 'org-a', roomId: 'room-a',
      messageId: 'msg-1', agentId: 'agent-a', requestedByUserId: 1, status: 'running', runId: 'sender-run',
      chainId: 'msg-1', hop: 0, createdAt: now, leaseExpiresAt: '2099-01-01T00:00:00.000Z' }).run()
    const result = await relayToAgent(baseInput)
    if (!result.ok || !result.jobId) throw new Error('expected relay job')
    db.update(teamRoomAgentJobs).set({ status: 'completed' }).where(eq(teamRoomAgentJobs.id, 'sender-job')).run()
    const dispatched = await sweepRoomAgentJobs({ fetchImpl: vi.fn(async () => new Response('unavailable', { status: 403 })) as typeof globalThis.fetch })
    expect(dispatched.claimed).toBe(1)
    await Promise.all(dispatched.settled)
  })

  it('queues a downstream job with chain fields and the original human as requester', async () => {
    seed({ id: 'agent-b', name: 'Bolt', harnessKind: 'pi' })
    const result = await relayToAgent(baseInput)
    expect(result).toMatchObject({ ok: true, jobId: expect.any(String) })
    const job = getDatabase().select().from(teamRoomAgentJobs).get()!
    expect(job).toMatchObject({ roomId: 'room-a', agentId: 'agent-b', requestedByUserId: 1, chainId: 'msg-1', hop: 1, status: 'queued' })
    const message = getDatabase().select().from(teamRoomMessages).all().find((row) => row.id === (result as { messageId: string }).messageId)!
    expect(message).toMatchObject({ senderType: 'agent', senderId: 'Aero' })
    expect(JSON.parse(message.metadataJson)).toMatchObject({ event: 'agent_relay', to_agent_id: 'agent-b', intent: 'request', hop: 1, chain_id: 'msg-1' })
  })

  it.each([['pi', 'opencode'], ['opencode', 'dsh'], ['dsh', 'opencode'], ['hermes', 'pi'], ['opencode', 'hermes']] as const)('relays from %s to %s without widening room authority', async (sender, receiver) => {
    seed({ id: 'agent-b', name: 'Bolt', harnessKind: receiver }, sender)
    const result = await relayToAgent(baseInput)
    expect(result).toMatchObject({ ok: true })
    const job = getDatabase().select().from(teamRoomAgentJobs).get()!
    expect(job).toMatchObject({ agentId: 'agent-b', requestedByUserId: 1, chainId: 'msg-1', hop: 1 })
    expect(roomRelayGrantScope({ isGroupSession: true, room: { id: 'room-a', agentRelayEnabled: 1 }, harnessKind: 'opencode' })).toEqual({ roomId: 'room-a' })
  })

  it('leaves an fyi message without waking the target', async () => {
    seed({ id: 'agent-b', name: 'Bolt', harnessKind: 'pi' })
    const result = await relayToAgent({ ...baseInput, intent: 'fyi' })
    expect(result).toMatchObject({ ok: true, jobId: null })
    expect(getDatabase().select().from(teamRoomAgentJobs).all()).toHaveLength(0)
    expect(getDatabase().select().from(teamRoomMessages).all()).toHaveLength(2)
  })

  it('starts a chain at hop 0 when a human relays manually', async () => {
    seed({ id: 'agent-b', name: 'Bolt', harnessKind: 'pi' })
    const result = await relayToAgent({ ...baseInput, fromAgentId: null, chainId: undefined, hop: undefined })
    expect(result).toMatchObject({ ok: true })
    const job = getDatabase().select().from(teamRoomAgentJobs).get()!
    expect(job).toMatchObject({ chainId: 'msg-1', hop: 0 })
    const message = getDatabase().select().from(teamRoomMessages).all().find((row) => row.id === job.messageId)!
    expect(message.senderType).toBe('human')
  })

  it('rejects relays when the room switch is off, the target is missing, self, an unsupported runtime, or over the hop limit', async () => {
    seed({ id: 'agent-b', name: 'Bolt', harnessKind: 'pi' })
    getDatabase().update(teamRooms).set({ agentRelayEnabled: 0 }).run()
    await expect(relayToAgent(baseInput)).resolves.toMatchObject({ ok: true })
    getDatabase().update(teamRooms).set({ agentRelayEnabled: 1 }).run()

    const missing = await relayToAgent({ ...baseInput, toAgentRef: 'Ghost' })
    expect(missing).toMatchObject({ ok: false, status: 404 })
    expect(missing.ok === false && missing.roster).toEqual(['Aero', 'Bolt'])

    await expect(relayToAgent({ ...baseInput, toAgentRef: 'Aero' })).resolves.toMatchObject({ ok: false, status: 422, error: expect.stringContaining('自己') })

    // dsh targets are supported relays now — they wake through the same submit path.
    getDatabase().update(agents).set({ harnessKind: 'dsh' }).where(eq(agents.id, 'agent-b')).run()
    await expect(relayToAgent({ ...baseInput, content: 'dsh 目标也应能被唤醒。' })).resolves.toMatchObject({ ok: true, jobId: expect.any(String) })
    // Unknown runtime kinds stay unsupported.
    getDatabase().update(agents).set({ harnessKind: 'custom' }).where(eq(agents.id, 'agent-b')).run()
    await expect(relayToAgent({ ...baseInput, content: 'custom 运行时仍被拒绝。' })).resolves.toMatchObject({ ok: false, status: 422, error: expect.stringContaining('运行时不支持') })
    getDatabase().update(agents).set({ harnessKind: 'pi' }).where(eq(agents.id, 'agent-b')).run()

    await expect(relayToAgent({ ...baseInput, hop: MAX_RELAY_HOP })).resolves.toMatchObject({ ok: false, status: 422, error: expect.stringContaining('上限') })
    await expect(relayToAgent({ ...baseInput, sourceMessageId: 'missing' })).resolves.toMatchObject({ ok: false, status: 422 })
    await expect(relayToAgent({ ...baseInput, content: '' })).resolves.toMatchObject({ ok: false, status: 422 })
  })

  it('returns the pending relay instead of queueing a duplicate', async () => {
    seed({ id: 'agent-b', name: 'Bolt', harnessKind: 'pi' })
    const first = await relayToAgent(baseInput)
    const second = await relayToAgent(baseInput)
    expect(second).toMatchObject({ ok: true, alreadyRelayed: true })
    expect(second.ok === true && second.messageId).toBe(first.ok === true ? first.messageId : '')
    expect(getDatabase().select().from(teamRoomAgentJobs).all()).toHaveLength(1)
    // Different content in the same chain queues a legitimate second job.
    const third = await relayToAgent({ ...baseInput, content: '另一个不同的请求。' })
    expect(third).toMatchObject({ ok: true, alreadyRelayed: false })
    expect(getDatabase().select().from(teamRoomAgentJobs).all()).toHaveLength(2)
  })
})

describe('roomRelayGrantScope', () => {
  it('scopes the RunGrant relay capability to Team runtimes in group rooms', () => {
    expect(roomRelayGrantScope({ isGroupSession: true, room: { id: 'room-a', agentRelayEnabled: 1 }, harnessKind: 'pi' })).toEqual({ roomId: 'room-a' })
    expect(roomRelayGrantScope({ isGroupSession: true, room: { id: 'room-a', agentRelayEnabled: true }, harnessKind: 'pi' })).toEqual({ roomId: 'room-a' })
    expect(roomRelayGrantScope({ isGroupSession: true, room: { id: 'room-a', agentRelayEnabled: 1 }, harnessKind: 'dsh' })).toEqual({ roomId: 'room-a' })
    expect(roomRelayGrantScope({ isGroupSession: true, room: { id: 'room-a', agentRelayEnabled: 0 }, harnessKind: 'pi' })).toEqual({ roomId: 'room-a' })
    expect(roomRelayGrantScope({ isGroupSession: false, room: { id: 'room-a', agentRelayEnabled: 1 }, harnessKind: 'pi' })).toBeUndefined()
    expect(roomRelayGrantScope({ isGroupSession: true, room: null, harnessKind: 'pi' })).toBeUndefined()
  })
})
