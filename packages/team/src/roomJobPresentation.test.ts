import { setLanguage } from './language'
import { beforeAll, afterAll, describe, expect, it } from 'vitest'
import type { RoomAgentJob, TaskMessage } from './api'
import { jobTextExcerpt, roomJobContext, roomToolDescription } from './roomJobPresentation'

const job = { id: 'job', message_id: 'request', agent_id: 'agent', agent_name: '管家 (dsh)', run_id: 'run-2' } as RoomAgentJob
const message = (id: string, text: string, extra = {}) => ({ id, text, user: 'alice', ts: '2026-10-28', ...extra }) as TaskMessage

describe('execution task and result context', () => {
  it('names the task from its source and uses only the same run and Agent reply', () => {
    const messages = [
      message('request', '@管家 (dsh)\n整理学生支持计划，生成合并报告。'),
      message('old', '旧报告', { sender_type: 'agent', sender_id: 'agent', metadata: { runtime_run_id: 'run-1' } }),
      message('right', '已整理三份计划，报告位于 shared/合并报告.md。', { sender_type: 'agent', sender_id: 'agent', metadata: { runtime_run_id: 'run-2' } }),
      message('other', '另一个成员的输出', { sender_type: 'agent', sender_id: 'other-agent', metadata: { runtime_run_id: 'run-2' } }),
      message('new', '另一项工作已完成', { sender_type: 'agent', sender_id: 'agent', metadata: { runtime_run_id: 'run-3' } }),
    ]
    expect(roomJobContext(job, messages)).toMatchObject({ title: '整理学生支持计划，生成合并报告。', resultMessageId: 'right', result: '已整理三份计划，报告位于 shared/合并报告.md。' })
    expect(roomJobContext({ ...job, run_id: null }, messages).result).toBeUndefined()
  })
  it('uses relay/assignment payloads rather than their short system notices', () => {
    for (const event of ['agent_relay', 'work_delegated', 'work_assigned']) {
      const result = roomJobContext(job, [message('request', '已交给智能体处理', { metadata: { event, content: '检查项目配额\n核对 shared 目录的权限。' } })])
      expect(result).toMatchObject({ title: '检查项目配额', request: '检查项目配额\n核对 shared 目录的权限。' })
    }
  })
  it('uses an associated work title and remains honest when old records are missing', () => {
    expect(roomJobContext(job, [], '学生支持计划')).toEqual({ title: '学生支持计划', request: undefined, result: undefined, resultMessageId: undefined })
    expect(roomJobContext(job, []).title).toBe('任务内容未记录')
    expect(roomJobContext(job, [message('request', '普通消息', { metadata: { content: '不可当作任务' } })]).request).toBe('普通消息')
  })
  it('keeps output paths readable in excerpts and handles Markdown without executing it', () => {
    expect(jobTextExcerpt('## 处理结果\n- 报告：[合并报告](shared/report.md)\n`shared/plan_final.md`')).toBe('处理结果 报告：合并报告 shared/plan_final.md')
    expect(jobTextExcerpt('abcde', 3)).toBe('abc…')
  })
})

describe('readable tool steps', () => {
  it('shows a file target even when provider arguments are wrapped or namespaced', () => {
    expect(roomToolDescription({ name: 'mcp__local__read_file', input: JSON.stringify({ arguments: { path: 'shared/学生支持计划.docx' } }) })).toEqual({ action: '读取文件', target: 'shared/学生支持计划.docx' })
    expect(roomToolDescription({ name: 'edit', input: '{"file_path":"src/app.ts"}' })).toEqual({ action: '修改文件', target: 'src/app.ts' })
    expect(roomToolDescription({ name: 'write_file', input: '{"path":"report.md","input":"正文"}' })).toEqual({ action: '写入文件', target: 'report.md' })
  })
  it('shows commands, search scope, and changed files without inventing tool success', () => {
    expect(roomToolDescription({ name: 'functions.exec_command', input: '{"cmd":"pnpm test"}' })).toEqual({ action: '执行命令', target: 'pnpm test' })
    expect(roomToolDescription({ name: 'grep', input: '{"pattern":"EXDEV","path":"packages/api"}' })).toEqual({ action: '搜索', target: 'EXDEV · packages/api' })
    expect(roomToolDescription({ name: 'apply_patch', input: '*** Begin Patch\n*** Update File: src/app.ts\n@@\n*** End Patch' })).toEqual({ action: '应用文件修改', target: 'src/app.ts' })
  })
  it('retains unknown tool names and unparseable arguments as evidence', () => {
    expect(roomToolDescription({ name: 'custom_action', input: '{"target":"data"}' })).toEqual({ action: 'custom_action', target: '{"target":"data"}' })
    expect(roomToolDescription({ name: 'read', input: '' })).toEqual({ action: '读取文件', target: '' })
  })
})

// The assertions in this suite check the Chinese UI copy.
beforeAll(() => setLanguage('zh-CN'))
afterAll(() => setLanguage('system'))
