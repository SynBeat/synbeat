import { expect, it } from 'vitest'
import { recordPrivateTaskEvent, privateTaskEvents } from './privateTaskProgress.js'
import type { PrivateTaskSnapshot } from './privateExecutionControl.js'
it('keeps independent child statuses and findings without merging them into the parent answer', () => {
  const snapshot: PrivateTaskSnapshot = { phase: 'working', output: '', approvals: [] }
  recordPrivateTaskEvent(snapshot, 'subagent_started', { subagentId: 'a', label: '核对', task: '核对工时' }, 1)
  recordPrivateTaskEvent(snapshot, 'subagent_started', { subagentId: 'b', label: '复核', task: '独立计算' }, 2)
  recordPrivateTaskEvent(snapshot, 'subagent_completed', { subagentId: 'a', output: '40人时' }, 3)
  recordPrivateTaskEvent(snapshot, 'subagent_status', { subagentId: 'b', status: 'cancelled', summary: '已停止' }, 4)
  expect(privateTaskEvents(snapshot.events)).toMatchObject([{ kind: 'tool', name: 'subagent', state: 'completed', result: '40人时' }, { kind: 'tool', state: 'failed', result: '已停止' }])
  expect(snapshot.output).toBe('')
})
it('preserves live text/tool order and completed tool inputs and outputs',()=>{
  const snapshot:PrivateTaskSnapshot={phase:'working',output:'',approvals:[]}
  recordPrivateTaskEvent(snapshot,'text_delta',{delta:'先检查'})
  recordPrivateTaskEvent(snapshot,'tool_call',{toolCallId:'a',toolName:'read',arguments:'{"path":"中文.txt"}'},1)
  recordPrivateTaskEvent(snapshot,'text_delta',{delta:'继续处理'})
  recordPrivateTaskEvent(snapshot,'tool_result',{toolCallId:'a',toolName:'read',content:'已读取'},2)
  expect(privateTaskEvents(snapshot.events)).toEqual([{kind:'text',text:'先检查'},{kind:'tool',id:'a',name:'read',input:'{"path":"中文.txt"}',result:'已读取',state:'completed',startedAt:1,endedAt:2},{kind:'text',text:'继续处理'}])
  recordPrivateTaskEvent(snapshot,'model_retry',{state:'retrying',discardTextChars:4})
  expect(snapshot.events?.map(event=>event.kind)).toEqual(['text','tool'])
})
it('bounds progress and rejects malformed device tool records',()=>{
  const snapshot:PrivateTaskSnapshot={phase:'working',output:'',approvals:[]}
  for(let i=0;i<250;i++)recordPrivateTaskEvent(snapshot,'tool_call',{toolCallId:String(i),toolName:'read',arguments:'x'.repeat(3000)})
  expect(JSON.stringify(snapshot.events).length).toBeLessThanOrEqual(262144)
  expect(()=>privateTaskEvents([{kind:'tool',id:'a',state:'completed'}])).toThrow()
})
it('keeps the cancellation reason when partial tool output reaches its limit',()=>{
  const snapshot:PrivateTaskSnapshot={phase:'working',output:'',approvals:[],events:[{kind:'tool',id:'long',name:'command',input:'build',state:'running',result:'x'.repeat(64000),startedAt:1}]}
  recordPrivateTaskEvent(snapshot,'run.cancelled',{},2)
  const event=privateTaskEvents(snapshot.events)?.[0]
  expect(event?.kind).toBe('tool')
  if(event?.kind!=='tool')throw new Error('Missing tool event')
  expect(event.result).toHaveLength(64000)
  expect(event.result?.endsWith('\n用户已中断，本工具未完成。')).toBe(true)
})

it('streams child findings separately and preserves completion after a late status', () => {
  const snapshot: PrivateTaskSnapshot = { phase: 'working', output: 'parent', approvals: [] }
  recordPrivateTaskEvent(snapshot, 'subagent_started', { subagentId: 'a', label: '核对', task: '核对数据' }, 1)
  recordPrivateTaskEvent(snapshot, 'subagent_status', { subagentId: 'a', status: 'running', summary: '部分发现' }, 2)
  expect(snapshot.events?.[0]).toMatchObject({ state: 'running', result: '部分发现' })
  recordPrivateTaskEvent(snapshot, 'subagent_completed', { subagentId: 'a', output: '完整结果' }, 3)
  recordPrivateTaskEvent(snapshot, 'subagent_status', { subagentId: 'a', status: 'running', summary: '过期片段' }, 4)
  expect(snapshot.events?.[0]).toMatchObject({ state: 'completed', result: '完整结果', endedAt: 3 })
  expect(snapshot.output).toBe('parent')
})


it('updates child metadata and text in place, then settles unfinished children on cancellation',()=>{
  const snapshot:PrivateTaskSnapshot={phase:'working',output:'parent',approvals:[]}
  recordPrivateTaskEvent(snapshot,'subagent_started',{subagentId:'a',label:'task'},1)
  recordPrivateTaskEvent(snapshot,'subagent_started',{subagentId:'a',label:'检查',task:'检查输出'},2)
  recordPrivateTaskEvent(snapshot,'subagent_event',{subagentId:'a',event:{type:'text_delta',delta:'发现',partial:'发现'}},3)
  expect(snapshot.events).toHaveLength(1)
  expect(snapshot.events?.[0]).toMatchObject({input:JSON.stringify({label:'检查',task:'检查输出'}),result:'发现',startedAt:1})
  recordPrivateTaskEvent(snapshot,'run.cancelled',{},4)
  recordPrivateTaskEvent(snapshot,'subagent_event',{subagentId:'a',event:{type:'text_delta',delta:'过期',partial:'过期'}},5)
  expect(snapshot.events?.[0]).toMatchObject({state:'failed',endedAt:4,result:'发现\n用户已中断，本工具未完成。'})
  expect(snapshot.output).toBe('parent')
})
