import { setLanguage } from './language'
import { beforeAll, afterAll, expect,it } from 'vitest'
import type {PrivateTask} from '@synbeat/types'
import {privateTaskProgress,privateTaskTiming,reconcilePrivateTask} from './privateTaskState'

const task=(revision:string,state:PrivateTask['state']='running',phase='thinking'):PrivateTask=>({
  id:'task',agent_id:'agent',session_id:'session',node_id:'cloud',consent_id:'consent',workspace_ref:'workspace',message:'test',
  execution_target:'cloud_sandbox',execution_mode:'cloud_loop',state,revision,created_at:'2026-12-07T00:00:00Z',ended_at:null,error:'',
  snapshot:{phase,output:'',approvals:[],events:[]},
})
it('accepts newer polling progress and rejects delayed queued SSE and poll responses',()=>{
  const queued=task('0:1:0','queued','queued'),thinking=task('1:3:4')
  let state=reconcilePrivateTask(queued,thinking)
  expect(state).toBe(thinking)
  state=reconcilePrivateTask(state,queued)
  expect(state).toBe(thinking)
  expect(reconcilePrivateTask(state,task('1:3:3'))).toBe(thinking)
})
it('orders numeric revisions and allows a retry to discard previously streamed text',()=>{
  const older=task('1:3:9'),next=task('1:3:10')
  older.snapshot.output='partial answer to discard'
  expect(reconcilePrivateTask(older,next)).toBe(next)
  expect(reconcilePrivateTask(task('1:20:50'),task('2:21:1'))?.revision).toBe('2:21:1')
})
it('preserves completion against delayed progress, including older device runtimes',()=>{
  const complete=task('1:4:5','completed','completed')
  expect(reconcilePrivateTask(complete,task('1:3:5'))).toBe(complete)
  delete complete.revision
  expect(reconcilePrivateTask(complete,{...task(''),revision:undefined})).toBe(complete)
  expect(reconcilePrivateTask(complete,{...task('0:1:0','queued','queued'),id:'next'})?.id).toBe('next')
})
it('uses one cumulative clock while the execution status changes',()=>{
  const waiting=task('1:3:1','running','waiting-model')
  expect(privateTaskProgress(waiting)).toEqual({phase:'waiting',label:'等待模型响应',since:Date.parse('2026-12-07T00:00:00Z')})
  expect(waiting.created_at).toBe('2026-12-07T00:00:00Z')
  expect(privateTaskProgress(task('1:2:1','queued','preparing')).label).toBe('正在准备执行')
  expect(privateTaskProgress(task('0:1:0','queued','queued'),false).label).toBe('等待执行')
  expect(privateTaskProgress({...task('0:1:0','queued','queued'),execution_target:'device'},false).label).toBe('等待设备上线')
})

it('keeps the same start and freezes the full duration when the task completes',()=>{
  const running=task('1:3:1')
  expect(privateTaskTiming(running)).toEqual({startedAt:Date.parse(running.created_at)})
  const completed={...running,state:'completed' as const,ended_at:'2026-12-07T00:01:18.350Z'}
  expect(privateTaskTiming(completed)).toEqual({startedAt:Date.parse(running.created_at),durationMs:78350})
  expect(privateTaskTiming({...completed,ended_at:'invalid'}).durationMs).toBeUndefined()
  expect(privateTaskTiming({...completed,ended_at:'2026-12-06T23:59:59Z'}).durationMs).toBeUndefined()
})

it('preserves startup, device and approval states before process output',()=>{
  expect(privateTaskProgress({...task('0:1:0','queued','queued'),execution_target:'device'},true).label).toBe('等待设备开始')
  expect(privateTaskProgress(task('1:3:1','queued','retrying')).label).toBe('正在重试准备')
  expect(privateTaskProgress(task('1:3:1','running','waiting-approval')).label).toBe('等待工具授权')
  expect(privateTaskProgress(task('1:3:1','cancelling')).label).toBe('正在停止')
})

// The assertions in this suite check the Chinese UI copy.
beforeAll(() => setLanguage('zh-CN'))
afterAll(() => setLanguage('system'))
