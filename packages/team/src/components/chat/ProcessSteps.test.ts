import { setLanguage } from '../../language'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeAll, afterAll, afterEach, expect, it, vi } from 'vitest'
import { ProcessGroup } from './ProcessSteps'
import { privateTaskBlocks, splitAgentTurn } from '../../agentTurnPresentation'

// The root Vitest config uses the classic JSX transform; Vite uses automatic JSX.
vi.stubGlobal('React', React)
afterAll(() => vi.unstubAllGlobals())
afterEach(() => vi.useRealTimers())
const render = (props: Omit<Parameters<typeof ProcessGroup>[0], 'renderBlock'>) =>
  renderToStaticMarkup(React.createElement(ProcessGroup, { ...props, renderBlock: block => block.kind === 'text' ? block.text : null }))

it('uses the same duration header and divider for text-only replies without an empty disclosure', () => {
  const turn = splitAgentTurn([{ kind: 'text', text: '回答' }])
  expect(turn.process).toEqual([])
  const html = render({ blocks: turn.process, durationMs: 78350 })
  expect(html).toContain('用时 1m18s')
  expect(html).toContain('border-b')
  expect(html).not.toContain('<details')
  const withProcess = render({ blocks: [{kind:'thinking',text:'检查过程'}], durationMs: 78350 })
  expect(withProcess).toContain('<details')
  expect(withProcess).toContain('用时 1m18s')
})

it('keeps the cumulative clock visible while a text-only answer streams', () => {
  vi.useFakeTimers()
  vi.setSystemTime(10000)
  expect(render({ blocks: [], running: true, startedAt: 1000 })).toContain('用时 9s')
})

it('uses only elapsed time in the header regardless of the active process block', () => {
  vi.useFakeTimers()
  vi.setSystemTime(10000)
  const thinking = render({blocks:[{kind:'thinking',text:'检查过程'}],running:true,startedAt:1000})
  const tool = render({blocks:[{kind:'tool',id:'read',name:'read',input:'{}',state:'running'}],running:true,startedAt:1000})
  const header = thinking.match(/<summary.*?<\/summary>/)?.[0]
  expect(header).toContain('用时 9s')
  expect(header).toBe(tool.match(/<summary.*?<\/summary>/)?.[0])
})

it('retains thinking, tool inputs and results beside the full turn duration', () => {
  const blocks = privateTaskBlocks({ phase: 'completed', output: '回答', final_text: '回答', approvals: [], events: [
    { kind: 'thinking', text: '检查过程' },
    { kind: 'tool', id: 'read', name: 'read', input: '说明.md', state: 'completed', result: '读取结果' },
    { kind: 'text', text: '回答' },
  ] })
  const turn = splitAgentTurn(blocks, { finalText: '回答' })
  const html = render({ blocks: turn.process, durationMs: 78350 })
  for (const text of ['用时 1m18s', '检查过程', '说明.md', '读取结果', 'process-thinking', 'process-tool-row']) expect(html).toContain(text)
  expect(turn.answer).toBe('回答')
})

it('keeps counting from submission when a live update carries a partial duration', () => {
  vi.useFakeTimers()
  const props = { blocks: [], running: true, startedAt: 1000, durationMs: 2000 }
  vi.setSystemTime(6000)
  expect(render(props)).toContain('用时 5s')
  vi.setSystemTime(10000)
  expect(render(props)).toContain('用时 9s')
  expect(render({...props,running:false,durationMs:8000})).toContain('用时 8s')
})

// The assertions in this suite check the Chinese UI copy.
beforeAll(() => setLanguage('zh-CN'))
afterAll(() => setLanguage('system'))
