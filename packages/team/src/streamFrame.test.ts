import {describe, expect, it} from 'vitest'
import {applyStreamFrame, type StreamFrameEntry} from './streamFrame'

type Row={id:string;text:string;tools:string[]}
const entry=(messageId:string,eventType:string,data:Record<string,unknown>,sessionId='session'):StreamFrameEntry=>({sessionId,messageId,eventType,data})
const apply=(row:Row,eventType:string,data:Record<string,unknown>):Row=>eventType==='text_delta'?{...row,text:row.text+String(data.delta)}:
  eventType==='tool_result'?{...row,tools:[...row.tools,String(data.toolCallId)]}:row

describe('stream frame commits',()=>{
  it('applies deltas in stream order and keeps the list identity when nothing is visible',()=>{
    const current:Row[]=[{id:'m',text:'Hel',tools:[]}]
    const latest={id:'m',text:'Hello world',tools:[]}
    const next=applyStreamFrame(current,[entry('m','text_delta',{delta:'lo'}),entry('m','text_delta',{delta:' w'}),entry('m','text_delta',{delta:'orld'})],latest,()=>true,apply)
    expect(next).toEqual([{id:'m',text:'Hello world',tools:[]}])
    expect(next).not.toBe(current)
    const hidden=applyStreamFrame(current,[entry('m','text_delta',{delta:'!'})],latest,()=>false,apply)
    expect(hidden).toBe(current)
    expect(applyStreamFrame(current,[entry('m','text_delta',{delta:'!'},'other-session')],latest,item=>item.sessionId==='session',apply)).toBe(current)
  })
  it('appends the latest run message once and never replays its events onto it',()=>{
    const current:Row[]=[{id:'user',text:'question',tools:[]}]
    const latest={id:'m',text:'Hi there',tools:['call-2']}
    const next=applyStreamFrame(current,[entry('m','text_delta',{delta:'Hi'}),entry('m','text_delta',{delta:' there'}),entry('m','tool_result',{toolCallId:'call-2'})],latest,()=>true,apply)
    expect(next).toEqual([{id:'user',text:'question',tools:[]},latest])
  })
  it('routes a tool result to the segment that started the tool while the new segment streams',()=>{
    const current:Row[]=[{id:'segment',text:'',tools:['call-1']},{id:'m',text:'Ans',tools:[]}]
    const next=applyStreamFrame(current,[entry('m','text_delta',{delta:'wer'}),entry('segment','tool_result',{toolCallId:'call-1'}),entry('m','text_delta',{delta:'!'})],
      {id:'m',text:'Answer!',tools:[]},()=>true,apply)
    expect(next).toEqual([{id:'segment',text:'',tools:['call-1','call-1']},{id:'m',text:'Answer!',tools:[]}])
  })
})
