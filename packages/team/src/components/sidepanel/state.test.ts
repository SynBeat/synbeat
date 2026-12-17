import { setLanguage } from '../../language'
import { beforeAll, afterAll, expect, it } from 'vitest'
import { closePanelTab, initialPanel, openPanelTab, selectPanelTab, syncPanelTask, type PanelTab, type TaskBlock } from './state'

it('reopens a file without replacing its original execution source', () => {
  const file: PanelTab = { id: 'file:a:report', kind: 'file', title: 'report.md', entry: { path: 'report.md', size: 1, mtime: 1 }, props: { workspaceId: 'a', title: 'report', onChanged() {} } }
  const opened = openPanelTab(initialPanel(), file)
  const reopened = openPanelTab(opened, { ...file, props: { ...file.props, workspaceId: 'b' } })
  expect(reopened.tabs).toHaveLength(2)
  expect(reopened.tabs[1]).toBe(file)
  expect(reopened.active).toBe(file.id)
})
it('closing a background tab preserves focus and closing the last tab opens tools', () => {
  const opened = openPanelTab(initialPanel(), { id: 'details', kind: 'details', title: '详情' })
  const remaining = closePanelTab(opened, 'new')
  expect(remaining.active).toBe('details')
  expect(closePanelTab(remaining, 'details')).toEqual({ tabs: [{ id: 'new', kind: 'new', title: '新标签页' }], active: 'new' })
})
it('streams an opened task without stealing focus or reopening a closed task', () => {
  const block: TaskBlock = { kind: 'tool', id: 'child', name: 'subagent', input: '{}', state: 'running' }
  const opened = openPanelTab(initialPanel(), { id: 'task:child', kind: 'task', title: '核对', block })
  const background = { ...opened, active: 'new' }
  const updated = syncPanelTask(background, { ...block, result: '正在核对' })
  expect(updated.active).toBe('new')
  expect(updated.tabs[1]).toMatchObject({ block: { result: '正在核对' } })
  const closed = closePanelTab(updated, 'task:child')
  expect(syncPanelTask(closed, { ...block, state: 'success' })).toBe(closed)
  const completed = syncPanelTask(updated, { ...block, state: 'success', result: '完成' })
  expect(syncPanelTask(completed, block)).toBe(completed)
})

it('returns to the previously viewed tab when closing, even when it is not adjacent', () => {
  let state = initialPanel()
  for (const id of ['a', 'b', 'c']) state = openPanelTab(state, {id,kind:'details',title:id})
  state = selectPanelTab(state, 'a')
  state = selectPanelTab(state, 'c')
  state = closePanelTab(state, 'c')
  expect(state.active).toBe('a')
  state = closePanelTab(state, 'a')
  expect(state.active).toBe('b')
})

// The assertions in this suite check the Chinese UI copy.
beforeAll(() => setLanguage('zh-CN'))
afterAll(() => setLanguage('system'))
