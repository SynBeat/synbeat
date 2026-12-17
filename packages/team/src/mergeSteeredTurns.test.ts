import {describe,it,expect} from 'vitest'
import {mergeSteeredTurns,type TurnMessage} from './mergeSteeredTurns'
import {splitAgentTurn,type AgentBlock} from './agentTurnPresentation'
const agent=(id:string,startedAt:number,text:string,durationMs?:number)=>({id,runId:'run',author:'Agent',startedAt,durationMs,blocks:[{kind:'text',text}] as AgentBlock[]})
describe('steering presentation',()=>{
 it('shows sending and pending below the same user bubble without stopping the live response',()=>{
  for(const [delivery,status] of [['steer_sending','sending'],['steer_pending','pending'],['steer',undefined]] as const){
   const rows:TurnMessage[]=[{...agent('first',1000,'still streaming'),running:true},{id:'request',author:'me',mine:true,runId:'run',text:'adjust',delivery}]
   const merged=mergeSteeredTurns(rows)
   expect(merged).toHaveLength(1)
   expect(merged[0]).toMatchObject({running:true,blocks:[{kind:'text',text:'still streaming'},{kind:'steering',text:'adjust',author:'me',delivery:status}]})
   expect(rows[0].blocks).toHaveLength(1)
  }
 })
 it('keeps one timer, both steering messages and intermediate answers in order, with only the last answer outside',()=>{
  const rows:TurnMessage[]=[{id:'input',author:'me',mine:true,runId:'run',text:'start'},agent('first',1000,'before',1000),{id:'steer',author:'me',mine:true,runId:'run',text:'adjust'},agent('second',2000,'middle',2000),{id:'steer2',author:'me',mine:true,runId:'run',text:'again'},agent('last',4000,'answer',3000)]
  const merged=mergeSteeredTurns(rows)
  expect(merged).toHaveLength(2)
  expect(merged[1]).toMatchObject({id:'first',startedAt:1000,durationMs:6000})
  expect(merged[1].blocks?.map(block=>'text' in block?block.text:'')).toEqual(['before','adjust','middle','again','answer'])
  expect(splitAgentTurn(merged[1].blocks!)).toMatchObject({answer:'answer',process:[{text:'before'},{kind:'steering',text:'adjust'},{text:'middle'},{kind:'steering',text:'again'}]})
  expect(rows[1].blocks).toHaveLength(1)
 })
 it('keeps the initial start time while streaming and does not merge another run or undelivered input',()=>{
  const rows:TurnMessage[]=[agent('first',1000,'before',1000),{id:'steer',author:'me',mine:true,runId:'run',text:'adjust',delivery:'steer'}, {...agent('second',2000,'after'),running:true}, {id:'pending',author:'me',mine:true,runId:'run',text:'not consumed',delivery:'undelivered'}, {...agent('next',4000,'other'),runId:'next'}]
  const merged=mergeSteeredTurns(rows)
  expect(merged).toHaveLength(3)
  expect(merged[0]).toMatchObject({startedAt:1000,running:true,durationMs:undefined})
  expect(merged[1].delivery).toBe('undelivered')
 })
})
