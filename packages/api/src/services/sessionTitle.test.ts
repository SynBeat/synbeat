import '../context.js'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { closeDatabase, getDatabase, getRawDatabase, initDatabase, organizations } from '@synbeat/core'
import { HubDatabaseAdapter } from '../db/adapter.js'
import { ensureSessionTitle } from './sessionTitle.js'

let adapter: HubDatabaseAdapter
beforeEach(() => {
  closeDatabase(); initDatabase(':memory:')
  getDatabase().insert(organizations).values({ id: 'title-org', slug: 'title-org', name: 'Titles' }).run()
  adapter = new HubDatabaseAdapter(getDatabase(), 'title-org')
  adapter.createAgent({ id: 'title-agent', name: 'Assistant', harnessKind: 'pi', createdBy: 'alice' })
  adapter.createSession('title-chat', 'title-agent')
})
afterEach(() => closeDatabase())

it('persists the first accepted question and preserves a manually renamed title', () => {
  adapter.createRun('first', 'title-chat')
  adapter.addMessage('first', 'user', '## 检查登录问题')
  expect(adapter.getSession('title-chat').title).toBe('检查登录问题')
  adapter.renameSession('title-chat', '我的登录排查')
  ensureSessionTitle('title-org', 'title-chat', '第二个问题')
  expect(adapter.getSession('title-chat').title).toBe('我的登录排查')
})

it('shows old untitled history from its first user message, not a tool or later question', () => {
  adapter.createRun('old', 'title-chat')
  adapter.addMessage('old', 'toolResult', '内部输出不能作为标题')
  adapter.addMessage('old', 'user', '整理项目资料')
  getRawDatabase().prepare('UPDATE sessions SET title=NULL WHERE id=?').run('title-chat')
  expect(adapter.listSessionsByAgent('title-agent')[0].title).toBe('整理项目资料')
  ensureSessionTitle('other-org', 'title-chat', '其他组织')
  expect(adapter.getSession('title-chat').title).toBeNull()
  ensureSessionTitle('title-org', 'title-chat', '继续处理其他事情')
  expect(adapter.getSession('title-chat').title).toBe('整理项目资料')
})

it('leaves an empty chat untitled', () => {
  expect(adapter.listSessionsByAgent('title-agent')[0].title).toBeNull()
})
