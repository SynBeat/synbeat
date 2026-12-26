import { describe, expect, it } from 'vitest'
import type { AgentSession } from './api'
import { forgetSession, isSessionDeleted, withoutDeletedSessions } from './sessionTombstones'

const session = (id: string): AgentSession => ({ id, title: id, created_at: '2026-12-24T00:00:00.000Z' } as AgentSession)

describe('sessions deleted elsewhere while a read is on its way', () => {
  it('cuts a deleted session out of a list that a read started before the deletion still brings', () => {
    const deleted = new Map<string, Set<string>>()
    forgetSession(deleted, 'agent', 'gone')
    expect(withoutDeletedSessions(deleted, 'agent', [session('keep'), session('gone')]).map(item => item.id)).toEqual(['keep'])
    expect(isSessionDeleted(deleted, 'agent', 'gone')).toBe(true)
    // The read still brought it, so it is kept in mind for the next one.
    expect(withoutDeletedSessions(deleted, 'agent', [session('keep'), session('gone')]).map(item => item.id)).toEqual(['keep'])
  })
  it('filters an old response even when a newer list without the session arrived first', () => {
    const deleted = new Map<string, Set<string>>()
    forgetSession(deleted, 'agent', 'gone')
    const later = [session('keep')]
    expect(withoutDeletedSessions(deleted, 'agent', later)).toBe(later)
    expect(withoutDeletedSessions(deleted, 'agent', [...later, session('gone')])).toEqual(later)
  })
  it('keeps the sessions of one agent apart from those of another', () => {
    const deleted = new Map<string, Set<string>>()
    forgetSession(deleted, 'one', 'shared-id')
    expect(withoutDeletedSessions(deleted, 'two', [session('shared-id')])).toHaveLength(1)
    expect(isSessionDeleted(deleted, 'one', 'shared-id')).toBe(true)
    expect(isSessionDeleted(deleted, 'one', undefined)).toBe(false)
  })
  it('returns the list it was given while nothing of that agent is deleted', () => {
    const deleted = new Map<string, Set<string>>()
    const sessions = [session('a')]
    expect(withoutDeletedSessions(deleted, 'agent', sessions)).toBe(sessions)
  })
})
