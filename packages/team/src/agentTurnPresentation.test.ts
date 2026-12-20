import {nativeTaskBlocks} from './agentTurnPresentation'
import { setLanguage } from './language'
import { beforeAll, afterAll, describe, expect, it } from 'vitest'
import { discardResponseTail, finishAgentTools, splitAgentTurn, groupProcessBlocks, processSegmentSummary, roomJobBlocks, privateTaskBlocks, toolFailureNotice, type AgentBlock } from './agentTurnPresentation'

it('distinguishes user interruption from a missing result without changing completed tools',()=>{
  const blocks:AgentBlock[]=[{kind:'tool',id:'done',name:'read',input:'',state:'success',result:'existing result'},{kind:'tool',id:'pending',name:'bash',input:'',state:'running'}]
  const cancelled=finishAgentTools(blocks,'cancelled',10)
  expect(cancelled[0]).toBe(blocks[0])
  expect(cancelled[1]).toMatchObject({state:'cancelled',result:'用户已中断，本工具未完成。',endedAt:10})
  expect(toolFailureNotice(cancelled)).toBe('1 项工具已由用户中断')
  expect(processSegmentSummary(cancelled).label).toBe('已读取文件，用户已中断')
  expect(finishAgentTools(blocks,'completed',10)[1]).toMatchObject({state:'error',result:'运行已结束，但没有收到工具结果。'})
})
it('keeps delivery status separate from the author and removes it once received',()=>{
 for(const delivery of ['pending','delivered'] as const){
  const blocks=privateTaskBlocks({phase:'working',output:'',approvals:[],events:[{kind:'steering',id:'request',text:'change direction',delivery}]})
  expect(blocks).toEqual([{kind:'steering',id:'request',text:'change direction',author:'你',delivery:delivery==='pending'?'pending':undefined}])
 }
})
const text = (text: string): AgentBlock => ({ kind: 'text', text })
const tool: AgentBlock = { kind: 'tool', id: 'read', name: 'read', input: '', state: 'success' }
it('keeps a tool dispatch failure visible when the reply completed', () => {
  const failed = { ...tool, state: 'error', result: '工具尚未派发；启动云端沙箱失败。' } as const
  const turn = splitAgentTurn([failed, text('暂时无法读取文件')])
  expect(turn.answer).toBe('暂时无法读取文件')
  expect(toolFailureNotice(turn.process)).toBe('1 项工具未执行')
  expect(toolFailureNotice([tool])).toBeUndefined()
  expect(toolFailureNotice([{ ...failed, result: 'Path not found' }])).toBe('1 项工具调用失败')
})
it('keeps interleaved local commentary and tools in order while streaming and after reload',()=>{
  const tool={id:'1',name:'Claude Code · read',arguments:'{}',result:'OK',state:'completed' as const}
  const live={outputText:'beforeafter',reasoningSummary:'think',tools:[tool],error:null,truncated:false,
    timeline:[{kind:'text' as const,end:6},{kind:'tool' as const,index:0},{kind:'thinking' as const,end:5},{kind:'text' as const,end:11}]}
  const blocks=nativeTaskBlocks(live,'running')
  expect(blocks.map(b=>b.kind)).toEqual(['text','tool','thinking','text'])
  expect(blocks[1]).toMatchObject({name:'read'})
  const restored=nativeTaskBlocks(JSON.parse(JSON.stringify({...live,streamText:live.outputText,outputText:'after'})),'completed')
  expect(restored).toEqual(blocks)
  expect(nativeTaskBlocks({...live,timeline:undefined},'completed').map(b=>b.kind)).toEqual(['thinking','tool','text'])
})
it('renders cloud and device progress through the same ordered blocks, with text-only output',()=>{
  expect(privateTaskBlocks({phase:'working',output:'flattened',approvals:[],events:[{kind:'text',text:'先检查'},{kind:'tool',id:'read',name:'read',input:'{"path":"a.md"}',result:'文件内容',state:'completed'},{kind:'text',text:'继续'}]})).toEqual([text('先检查'),{...tool,input:'{"path":"a.md"}',result:'文件内容'},text('继续')])
  expect(privateTaskBlocks({phase:'working',output:'旧回复',approvals:[],tools:[{id:'read',name:'read',state:'completed'}]})).toEqual([text('旧回复')])
})
describe('one answer and one process per turn', () => {
  it('repairs an old concatenated final reply without dropping commentary',()=>{
    const blocks=[text('开始'),tool,text('完成')]
    expect(splitAgentTurn(blocks,{finalText:'开始完成'})).toEqual({answer:'完成',process:[text('开始'),tool]})
    expect(splitAgentTurn(blocks,{finalText:'其他完成'}).answer).toBe('其他完成')
  })
  it('folds commentary and tools while leaving the final answer once', () => {
    expect(splitAgentTurn([text('我先看看'), tool, text('完成了')])).toEqual({ answer: '完成了', process: [text('我先看看'), tool] })
  })
  it('honors runtime final text even when deltas combine commentary and answer', () => {
    expect(splitAgentTurn([text('检查中\n\n完成了')], { finalText: '完成了' })).toEqual({ answer: '完成了', process: [text('检查中')] })
  })
  it('keeps an answer visible when memory housekeeping follows it', () => {
    expect(splitAgentTurn([text('实质回答'), tool])).toEqual({ answer: '实质回答', process: [tool] })
  })
  it('does not present commentary before a running tool as the final reply', () => {
    expect(splitAgentTurn([text('检查中'), tool], { running: true })).toEqual({ answer: '', process: [text('检查中'), tool] })
  })
  it('never removes an earlier identical reply or nonmatching transcript', () => {
    const blocks = [text('完成'), tool, text('完成')]
    expect(splitAgentTurn(blocks, { finalText: '完成' }).process).toEqual([text('完成'), tool])
    expect(splitAgentTurn(blocks, { finalText: '其他回答' }).process).toEqual(blocks)
    expect(blocks).toHaveLength(3)
  })
  it('honors an explicitly empty final reply and handles reasoning-only runs', () => {
    expect(splitAgentTurn([text('过程')], { finalText: '' })).toEqual({ answer: '', process: [text('过程')] })
    expect(splitAgentTurn([{ kind: 'thinking', text: '思考' }]).answer).toBe('')
  })
})

it('keeps consecutive reasoning and tools in one segment until commentary text arrives',()=>{
 const thinking:AgentBlock={kind:'thinking',text:'checking'}
 expect(groupProcessBlocks([thinking,tool,thinking,tool,text('阶段结果'),thinking,tool])).toEqual([[thinking,tool,thinking,tool],[text('阶段结果')],[thinking,tool]])
})

it('shows current thinking while live and only tool actions after completion',()=>{
 const blocks:AgentBlock[]=[tool,{...tool,id:'command',name:'bash',state:'success'},{kind:'thinking',text:'continuing'}]
 expect(processSegmentSummary(blocks,true).label).toBe('正在思考，已读取文件、运行命令')
 expect(processSegmentSummary(blocks,false).label).toBe('已读取文件、运行命令')
 expect(processSegmentSummary([tool,{kind:'thinking',text:'next step'}],true).target).toBe('')
 expect(processSegmentSummary([...blocks,{...tool,id:'write',name:'write',state:'running'}],true).label).toBe('正在编辑文件，已读取文件、运行命令')
 expect(processSegmentSummary([{kind:'thinking',text:'thinking'}],true).label).toBe('正在思考')
})

it('renders current room events without reconstructing retired tool snapshots',()=>{
 expect(roomJobBlocks({status:'running',progress:{events:[{kind:'text',text:'检查中'},{kind:'tool',id:'read',name:'read',input:'a.md',result:'文件内容',state:'completed'}]}})).toEqual([text('检查中'),{...tool,input:'a.md',result:'文件内容'}])
 const historical=roomJobBlocks({status:'interrupted',progress:{tools:[{id:'read',name:'read',status:'running'}]}})
 expect(historical).toEqual([])
 expect(roomJobBlocks({status:'completed',progress:{tools:[{id:'read',name:'read',status:'completed'}]}})).toEqual([])
})

it('discards only failed response text and thinking while retaining completed actions',()=>{
 const blocks:AgentBlock[]=[text('earlier'),tool,{kind:'thinking',text:'old thought'},text('partial response')]
 expect(discardResponseTail(blocks,16,11)).toEqual([text('earlier'),tool])
 expect(blocks).toHaveLength(4)
 expect(discardResponseTail([text('earlierpartial')],7,0)).toEqual([text('earlier')])
})

// The assertions in this suite check the Chinese UI copy.
beforeAll(() => setLanguage('zh-CN'))
afterAll(() => setLanguage('system'))
