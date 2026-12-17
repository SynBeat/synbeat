import { translator } from './messages.i18n'
import { describe, expect, it } from 'vitest'
import type { RoomAgentJob, RoomWorkActivity, WorkItem } from './api'
import { jobsForWork, otherRoomJobs, workbenchItems, workbenchStatus } from './roomWorkbench'

const work = (id: string, extra = {}) => ({ id, title: id, state: 'running', active_task_id: `${id}-task`, updated_at: '2026-10-26', ...extra }) as WorkItem
const activity = (id: string, extra = {}) => ({ work_item_id: id, task_ids: [`${id}-task`, `${id}-collaborator`], task: { id: `${id}-task`, status: 'running', to_user: 'alice', to_agent: 'agent', ...extra } }) as RoomWorkActivity
const job = (id: string, task_id: string | null, extra = {}) => ({ id, task_id, status: 'running', created_at: '2026-10-26', progress: {}, ...extra }) as RoomAgentJob

describe('room workbench ownership and attention', () => {
  it('keeps work states and approval logic stable when changing language', () => {
    const en = translator('en')
    const tasks = [work('review', { requires_my_action: true, my_action: 'review' })]
    const events = [activity('review', { status: 'submitted' })]
    expect(workbenchItems(tasks, events, [], 'alice', en)[0]).toMatchObject({ label: 'Delivered · Awaiting review', needsAction: true })
    expect(workbenchStatus(tasks, events, [], 'alice', true, en)).toMatchObject({ label: 'Awaiting approval', tone: 'attention' })
    expect(workbenchStatus(tasks, events, [], 'alice', true)).toMatchObject({ label: '待审批', tone: 'attention' })
  })
  it('keeps collaborators and retries inside their own work, independent of selection', () => {
    const jobs = [job('a', 'one-task'), job('b', 'one-collaborator'), job('retry', 'one-task'), job('c', 'two-task'), job('chat', null), job('unknown', 'hidden-task')]
    expect(jobsForWork(work('one'), [activity('one'), activity('two')], jobs).map(item => item.id)).toEqual(['a', 'b', 'retry'])
    expect(otherRoomJobs([work('one'), work('two')], [activity('one'), activity('two')], jobs).map(item => item.id)).toEqual(['chat', 'unknown'])
  })
  it('uses each work’s task and jobs instead of copying the selected run state', () => {
    const result = workbenchItems([work('one'), work('two')], [activity('one'), activity('two')], [job('a', 'one-task'), job('b', 'two-task', { status: 'interrupted', error: '设备断开' })], 'alice')
    expect(result.find(item => item.work.id === 'one')).toMatchObject({ label: '执行中', needsAction: false })
    expect(result.find(item => item.work.id === 'two')).toMatchObject({ label: '执行受阻', description: '设备断开' })
  })
  it('respects server eligibility and does not count ongoing Agent work as human action', () => {
    const result = workbenchItems([
      work('agent', { requires_my_action: true, my_action: 'work' }),
      work('review', { requires_my_action: true, my_action: 'review' }),
      work('someone-else', { requires_my_action: false, my_action: null }),
      work('human', { requires_my_action: true, my_action: 'work' }),
    ], [activity('agent'), activity('review', { status: 'submitted' }), activity('someone-else', { status: 'submitted' }), activity('human', { to_agent: undefined })], [job('running', 'agent-task')], 'alice')
    expect(result.filter(item => item.needsAction).map(item => item.work.id).sort()).toEqual(['human', 'review'])
  })
  it('keeps cancelled, paused and completed work distinct from stale execution', () => {
    const result = workbenchItems([work('cancel', { state: 'cancelled' }), work('pause', { state: 'paused' }), work('done', { state: 'done', requires_my_action: true, my_action: 'review' })], [], [], 'alice')
    expect(result.find(item => item.work.id === 'cancel')).toMatchObject({ label: '已取消', finished: true })
    expect(result.find(item => item.work.id === 'pause')).toMatchObject({ label: '已暂停', finished: false })
    expect(result.find(item => item.work.id === 'done')).toMatchObject({ label: '已完成', needsAction: false })
  })
  it('does not invent progress if the activity endpoint has no permitted task', () => {
    expect(workbenchItems([work('hidden')], [], [], 'alice')[0]).toMatchObject({ label: '状态待同步', needsAction: false })
  })
  it('keeps approvals and human actions visible in the launcher while executions run', () => {
    const works = [work('review', { requires_my_action: true, my_action: 'review' })]
    const activities = [activity('review', { status: 'submitted' })]
    const jobs = [job('chat', null), job('old', null, { status: 'completed' })]
    expect(workbenchStatus(works, activities, jobs, 'alice', false)).toMatchObject({ label: '1 待处理', tone: 'attention', description: '1 项工作待处理，1 个会话运行中' })
    expect(workbenchStatus(works, activities, jobs, 'alice', true)).toMatchObject({ label: '待审批', tone: 'attention' })
    expect(workbenchStatus([], [], jobs, 'alice', false)).toMatchObject({ label: '1 进行中', tone: 'busy' })
    expect(workbenchStatus([work('one')], [activity('one')], [...jobs, job('work', 'one-task')], 'alice', false)).toMatchObject({ label: '2 进行中', tone: 'busy' })
    expect(workbenchStatus([], [], [jobs[1]], 'alice', false)).toMatchObject({ label: '暂无运行', tone: 'idle' })
  })
})
