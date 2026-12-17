import { describe, expect, it } from 'vitest'
import { roomWorkState } from './roomWorkState'
import type { RoomAgentJob } from './api'
const task = { id: 'task', status: 'pending', to_agent: 'agent' }
const job = (status: RoomAgentJob['status'], extra = {}) => ({ id: 'job', task_id: 'task', status, created_at: '2026-10-25', attempt: 0, progress: {}, ...extra }) as RoomAgentJob

describe('work progress reflects actual execution', () => {
  it('never labels an unstarted assignment as running', () => {
    expect(roomWorkState(task, [])).toMatchObject({ label: '待执行', state: 'waiting' })
    expect(roomWorkState(task, [job('queued', { progress: { waiting_reason: 'device_offline' } })])).toMatchObject({ label: '等待设备上线', state: 'waiting' })
    expect(roomWorkState(task, [job('interrupted', { error: '执行环境未配置' })])).toMatchObject({ label: '执行受阻', state: 'waiting', description: '执行环境未配置' })
  })
  it('distinguishes execution, collaboration and human review', () => {
    expect(roomWorkState({ ...task, status: 'running' }, [job('running')]).state).toBe('running')
    expect(roomWorkState({ ...task, status: 'running' }, [job('completed')]).label).toBe('等待协作结果')
    expect(roomWorkState({ ...task, status: 'submitted' }, [job('completed')])).toMatchObject({ label: '已交付 · 等待确认', state: 'waiting' })
  })
})
