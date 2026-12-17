import { setLanguage } from './language'
import { beforeAll, afterAll, describe,it,expect } from 'vitest'
import type {RoomAgentJob} from './api'
import {roomAgentReply} from './roomAgentReply'
import {agentProgressLabel} from './agentProgress'
import {splitAgentTurn} from './agentTurnPresentation'

const job=(extra:Partial<RoomAgentJob>={})=>({id:'job',status:'running',created_at:'2026-11-01T10:00:00Z',started_at:'2026-11-01T10:00:01Z',progress:{events:[]},...extra}) as RoomAgentJob
describe('room replies share private chat presentation',()=>{
 it.each(['preparing','waiting','device'] as const)('uses the native %s phase before the first content arrives',phase=>{
  const content=roomAgentReply(job({progress:{startup:{phase,since:'2026-11-01T10:00:02Z'},events:[]}}))
  expect(content).toMatchObject({running:true,blocks:[],progress:{phase,since:Date.parse('2026-11-01T10:00:02Z')}})
  expect(agentProgressLabel(content.progress)).toBe(phase==='preparing'?'正在准备':phase==='waiting'?'等待响应':'等待执行设备')
 })
 it('keeps queued and retrying replies visible without inventing any tool records',()=>{
  const queued=roomAgentReply(job({status:'queued',progress:{waiting_reason:'device_offline',events:[]}}))
  expect(queued.running).toBe(true);expect(queued.blocks).toEqual([])
  expect(agentProgressLabel(queued.progress)).toBe('等待设备上线')
  expect(agentProgressLabel(roomAgentReply(job({status:'retry_wait'})).progress)).toBe('等待重试')
 })
 it('keeps recorded thinking and tools in the process and exactly one completed answer outside',()=>{
  const content=roomAgentReply(job({status:'completed',completed_at:'2026-11-01T10:00:06Z',progress:{events:[{kind:'thinking',text:'checking'},{kind:'tool',id:'read',name:'read',input:'{}',state:'completed',result:'verified'},{kind:'text',text:'Done.'}]}}),'Done.')
  expect(content).toMatchObject({running:false,durationMs:6000})
  const turn=splitAgentTurn(content.blocks,{finalText:content.finalText})
  expect(turn.answer).toBe('Done.');expect(turn.process.map(block=>block.kind)).toEqual(['thinking','tool'])
 })
 it('does not mistake missing terminal history for an explicitly empty answer',()=>{
  const events:RoomAgentJob['progress']['events']=[{kind:'tool',id:'read',name:'read',input:'{}',state:'completed'},{kind:'text',text:'Done.'}]
  const pending=roomAgentReply(job({status:'completed',progress:{events}}))
  expect(pending.finalText).toBeUndefined()
  expect(splitAgentTurn(pending.blocks,pending).answer).toBe('Done.')
  const empty=roomAgentReply(job({status:'completed',progress:{events,final_text:''}}))
  expect(splitAgentTurn(empty.blocks,empty).answer).toBe('')
 })
 it('shows a stopped or failed run even when it produced no content',()=>{
  expect(roomAgentReply(job({status:'cancelled'}))).toMatchObject({running:false,blocks:[],failure:'已停止'})
  expect(roomAgentReply(job({status:'cancelled',error:'停止前已尝试 3 次模型请求，最近一次失败：今日内测模型额度已用完。'}))).toMatchObject({
   running:false,blocks:[],failure:'已停止 · 停止前已尝试 3 次模型请求，最近一次失败：今日内测模型额度已用完。',
  })
  expect(roomAgentReply(job({status:'interrupted',error:'设备已断开'}))).toMatchObject({running:false,blocks:[],failure:'设备已断开'})
  expect(roomAgentReply(job({status:'failed',error:'今日内测模型额度已用完。'}),'今日内测模型额度已用完。')).toMatchObject({
   running:false,blocks:[],finalText:undefined,failure:'今日内测模型额度已用完。',
  })
 })
 it('surfaces live model retry progress with observed attempts and reason',()=>{
  expect(roomAgentReply(job({status:'running',progress:{events:[],model_requests:{attempts:3,ok:0,retrying:true,last_status:429,last_error:'今日内测模型额度已用完。'}}}))).toMatchObject({
   running:true,modelRetry:{attempt:3,status:429,error:'今日内测模型额度已用完。'},
  })
 })
})

// The assertions in this suite check the Chinese UI copy.
beforeAll(() => setLanguage('zh-CN'))
afterAll(() => setLanguage('system'))
