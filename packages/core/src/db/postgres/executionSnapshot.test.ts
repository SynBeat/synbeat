import {expect,it} from 'vitest'
import {executionSnapshot} from './executionSnapshot.js'
import {executionFailureMessage,safeFailureMessage} from './executions.js'

it('distinguishes preparation, model wait, reasoning and response from the ordered transcript',()=>{
  expect(executionSnapshot([],'preparing').phase).toBe('preparing')
  expect(executionSnapshot([],'running').phase).toBe('waiting-model')
  const thinking={role:'reasoning' as const,content:'checking the calculation'}
  expect(executionSnapshot([thinking],'running')).toMatchObject({phase:'thinking',events:[{kind:'thinking',text:thinking.content}]})
  const call={role:'toolCall' as const,content:'{}',toolCallId:'read',toolName:'read'}
  expect(executionSnapshot([thinking,call],'running').phase).toBe('working')
  expect(executionSnapshot([thinking,call,{role:'toolResult',content:'ok',toolCallId:'read'}],'running').phase).toBe('waiting-model')
  expect(executionSnapshot([thinking,{role:'assistant',content:'1813'}],'running').phase).toBe('responding')
})

it('publishes the final answer with terminal progress while retaining commentary and tools',()=>{
  const messages=[{role:'assistant',content:'Checking…'},{role:'toolCall',toolName:'read',toolCallId:'read',content:'{}'},{role:'toolResult',toolName:'read',toolCallId:'read',content:'ok'},{role:'assistant',content:'Done.'}] as const
  const snapshot=executionSnapshot([...messages],'completed',true,'Done.')
  expect(snapshot).toMatchObject({phase:'completed',output:'Checking…Done.',final_text:'Done.'})
  expect(snapshot.events).toHaveLength(3)
  expect(executionSnapshot([...messages],'running').final_text).toBeUndefined()
  expect(executionSnapshot([...messages],'completed',true).final_text).toBe('Done.')
  expect(executionSnapshot([...messages],'completed',true,'').final_text).toBe('')
})
it('bounds an authoritative answer even when JSON escaping expands its size',()=>{
  const snapshot=executionSnapshot([{role:'assistant',content:'x'.repeat(32768)}],'completed',true,'\u0001'.repeat(65536))
  expect(Buffer.byteLength(JSON.stringify(snapshot))).toBeLessThanOrEqual(440000)
  expect(snapshot.final_text?.length).toBeGreaterThan(0)
})
it('records live model retry activity and clears retrying flag on terminal snapshots',()=>{
  const live=executionSnapshot([],'running',false,undefined,{modelRequests:{attempts:3,ok:0,retrying:true,lastStatus:429,lastError:'今日内测模型额度已用完。'}})
  expect(live.model_requests).toEqual({attempts:3,ok:0,retrying:true,last_status:429,last_error:'今日内测模型额度已用完。'})
  const failed=executionSnapshot([],'failed',true,undefined,{modelRequests:{attempts:3,ok:0,retrying:true,lastStatus:429,lastError:'今日内测模型额度已用完。'},failureMessage:'今日内测模型额度已用完。'})
  expect(failed.model_requests).toEqual({attempts:3,ok:0,last_status:429,last_error:'今日内测模型额度已用完。'})
  expect(failed.failure_message).toBe('今日内测模型额度已用完。')
})
it('sanitizes failure messages and prefers stored reason over generic failure code',()=>{
  expect(safeFailureMessage('Error with Bearer secret-token and api_key=sk-1234567890abcdef \nline2')).toBe('Error with [已隐藏] and [已隐藏] line2')
  expect(executionFailureMessage('runtime_failed','今日内测模型额度已用完。')).toBe('今日内测模型额度已用完。')
  expect(executionFailureMessage('runtime_failed',null)).toBe('执行未完成（runtime_failed）。')
})
