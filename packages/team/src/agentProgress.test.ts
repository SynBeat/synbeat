import { setLanguage } from './language'
import { beforeAll, afterAll, describe, expect, it } from 'vitest'
import { advanceAgentProgress, agentProgressLabel } from './agentProgress'

describe('pending Agent progress',()=>{
  it('does not call an unknown runtime preparation or reasoning',()=>{
    const progress=advanceAgentProgress(undefined,'run.started',{source:'opencode'},100)
    expect(progress).toBeUndefined()
    expect(agentProgressLabel(progress)).toBe('智能体正在处理')
  })
  it('advances only when a provider request is reported, without resetting on duplicate or late events',()=>{
    expect(advanceAgentProgress(undefined,'run.started',{source:'dsh'},90)?.phase).toBe('preparing')
    const preparing=advanceAgentProgress(undefined,'run.started',{source:'pi'},100)
    expect(agentProgressLabel(preparing)).toBe('正在准备')
    expect(advanceAgentProgress(preparing,'runtime.timing',{phase:'native_ready'},150)).toBe(preparing)
    const waiting=advanceAgentProgress(preparing,'runtime.timing',{phase:'model_request'},200)
    expect(waiting).toEqual({phase:'waiting',since:200})
    expect(agentProgressLabel(waiting)).toBe('等待响应')
    expect(advanceAgentProgress(waiting,'runtime.timing',{phase:'model_request'},300)).toBe(waiting)
    expect(advanceAgentProgress(waiting,'run.started',{source:'pi'},400)).toBe(waiting)
  })
})

it('reports compaction and the actual restored phase instead of preparation',()=>{
 const phase=advanceAgentProgress({phase:'preparing',since:1},'context_compaction.started',{},2)
 expect(agentProgressLabel(phase)).toBe('正在压缩上下文')
 expect(advanceAgentProgress(phase,'run.heartbeat',{phase:'thinking',since:5},10)).toEqual({phase:'thinking',since:5})
})

// The assertions in this suite check the Chinese UI copy.
beforeAll(() => setLanguage('zh-CN'))
afterAll(() => setLanguage('system'))
