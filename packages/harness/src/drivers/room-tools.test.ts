import { afterEach, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { remoteAcpToolClient } from './remote-acp-tool-bridge.js'
import { requestRemoteAcpTool } from './remote-acp-tool-client.js'
import { apply } from './dsh-remote-tools.js'
import { opencodeRoomTools } from './opencode-room-tools.js'
import type { RuntimeRoomExecutor, RuntimeMemoryExecutor, RuntimeFollowupExecutor } from '@synbeat/types'

afterEach(()=>vi.unstubAllEnvs())
it.each([true,false])('advertises and enforces the same bash budget for device=%s',async remoteDevice=>{
  const workspace=await mkdtemp(join(tmpdir(),'synbeat-device-policy-'))
  const abort=new AbortController()
  const execute=vi.fn(async()=>({output:'ok'}))
  const launch=remoteAcpToolClient({sessionId:'chat',runId:'run',workspace,signal:abort.signal,remoteDevice},execute,vi.fn(),undefined,async(_options,env)=>{
    for(const [key,value] of Object.entries(env))vi.stubEnv(key,value)
    return {dispose:async()=>{}} as any
  })
  const client=await launch({env:{},command:'fixture',args:[],cwd:workspace} as any)
  try {
    const registered=new Map<string,any>()
    apply({on:()=>{},tools:{guard:()=>{},register:(tool:any)=>registered.set(tool.name,tool)}})
    const max=remoteDevice?300:1800
    expect(registered.get('bash').parameters.properties.timeout.maximum).toBe(max)
    expect(registered.get('bash').parameters.properties.execution_scope.enum).toEqual(remoteDevice?['workspace','computer']:['workspace'])
    if(!remoteDevice)await expect(requestRemoteAcpTool('bash',{command:'build',execution_scope:'computer',timeout:600},'bad-scope',abort.signal)).rejects.toThrow('workspace')
    await requestRemoteAcpTool('bash',{command:'build'},'default',abort.signal)
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({operation:expect.objectContaining({timeoutMs:remoteDevice?60000:120000})}),expect.anything())
    await expect(requestRemoteAcpTool('bash',{command:'build',timeout:max+1},'invalid',abort.signal)).rejects.toThrow('1 to '+max)
    expect(execute).toHaveBeenCalledOnce()
  }finally{await client.dispose();await rm(workspace,{recursive:true,force:true})}
})
it.each([true,false])('remote plugins bind room tools only to authorized room runs (%s)',async enabled=>{
  const workspace = await mkdtemp(join(tmpdir(),'ax-room-tools-'))
  const abort = new AbortController()
  const dispatch = vi.fn<RuntimeRoomExecutor>(async()=>({ok:true,messageId:'relay-message',jobQueued:true}))
  const memory = vi.fn<RuntimeMemoryExecutor>(async()=>({status:'recalled',scope:'space',version:'1',content:'Shared facts',message:'Read'}))
  const followup = vi.fn<RuntimeFollowupExecutor>(async()=>({items:[]}))
  const launch = remoteAcpToolClient({sessionId:'chat',runId:'run',workspace,signal:abort.signal,roomTools:enabled?dispatch:undefined},vi.fn(),memory,followup,async(_options,env)=>{
    for (const [key,value] of Object.entries(env)) vi.stubEnv(key,value)
    return {dispose:async()=>{}} as any
  })
  const client = await launch({env:{},command:'fixture',args:[],cwd:workspace} as any)
  try {
    const registered = new Map<string,any>()
    apply({on:()=>{},tools:{guard:()=>{},register:(tool:any)=>registered.set(tool.name,tool)}})
    expect(registered.has('send_to_agent')).toBe(enabled)
    expect(registered.has('manage_team')).toBe(enabled)
    expect(registered.has('manage_schedule')).toBe(enabled)
    const invoke = (name:string,args:Record<string,unknown>)=>requestRemoteAcpTool(name,args,'call',abort.signal)
    if (!enabled) {
      await expect(invoke('send_to_agent',{to:'Reviewer',intent:'request',content:'Review'})).rejects.toThrow('unavailable')
      await expect(invoke('manage_schedule',{action:'list'})).rejects.toThrow('unavailable')
      expect(dispatch).not.toHaveBeenCalled()
      return
    }
    const receipt = await registered.get('send_to_agent').execute({to:'Reviewer',intent:'request',content:'Review'},{callId:'call',signal:abort.signal,agent:{id:'native-chat'}})
    expect(JSON.parse(receipt)).toMatchObject({messageId:'relay-message',jobQueued:true})
    const openCode = opencodeRoomTools((name,args)=>invoke(name,args))
    const management = await openCode.manage_team.execute({action:'list'},{} as any)
    expect(JSON.parse(typeof management === 'string' ? management : management.output)).toMatchObject({ok:true})
    expect(dispatch.mock.calls[0][0]).toMatchObject({toAgentRef:'Reviewer',intent:'request'})
    expect(dispatch.mock.calls[1][0]).toMatchObject({teamAction:{action:'list'}})
    await registered.get('manage_schedule').execute({action:'list'},{callId:'schedule-call',signal:abort.signal,agent:{id:'native-chat'}})
    await openCode.manage_schedule.execute({action:'pause',id:'schedule'},{} as any)
    expect(dispatch.mock.calls[2][0]).toMatchObject({toolCallId:expect.stringMatching(/^[a-f0-9]{64}$/),scheduleAction:{action:'list'}})
    expect(dispatch.mock.calls[3][0]).toMatchObject({scheduleAction:{action:'pause',id:'schedule'}})
    await expect(invoke('send_to_agent',{to:'Reviewer',intent:'request',content:'Review',roomId:'forged'})).rejects.toThrow()
    await registered.get('memory').execute({action:'recall',scope:'space'},{callId:'memory-call',signal:abort.signal,agent:{id:'native-chat'}})
    await registered.get('manage_followup').execute({action:'list'},{callId:'followup-call',signal:abort.signal,agent:{id:'native-chat'}})
    expect(memory.mock.calls[0][0]).toMatchObject({sessionId:'chat',runId:'run',operation:{action:'recall',scope:'space'}})
    expect(followup.mock.calls[0][0]).toMatchObject({sessionId:'chat',runId:'run',operation:{action:'list'}})
  } finally { await client.dispose(); await rm(workspace,{recursive:true,force:true}) }
})

it('keeps the same ACP bridge alive after schedule validation, execution and serialization failures', async () => {
  const schedule = vi.fn<import('@synbeat/types').RuntimeScheduleExecutor>()
    .mockRejectedValueOnce(new Error('schedule unavailable'))
    .mockResolvedValueOnce({ invalid: 1n })
    .mockResolvedValue({ items: [] })
  let endpoint = '', token = ''
  const launch = remoteAcpToolClient({
    sessionId: 'chat', runId: 'run', workspace: tmpdir(), signal: new AbortController().signal, schedule,
  }, vi.fn(), vi.fn(), undefined, async (_, env) => {
    endpoint = env.SYNBEAT_ACP_TOOL_URL!
    token = env.SYNBEAT_ACP_TOOL_TOKEN!
    return { dispose: async () => {} } as any
  }, 'loopback')
  const client = await launch({ env: {}, command: 'fixture', args: [], cwd: tmpdir() } as any)
  const invoke = (callId: string, action = 'list') => fetch(endpoint, {
    method: 'POST', headers: { authorization: token },
    body: JSON.stringify({ tool: 'manage_schedule', callId, args: { action } }),
  })
  try {
    const invalid = await invoke('invalid', 'invalid-action')
    expect(invalid.status).toBe(422)
    expect(await invalid.text()).toBeTruthy()
    expect(schedule).not.toHaveBeenCalled()
    const failed = await invoke('failed')
    expect(failed.status).toBe(422)
    expect(await failed.text()).toBe('schedule unavailable')
    const malformed = await invoke('malformed')
    expect(malformed.status).toBe(422)
    await malformed.text()
    const healthy = await invoke('healthy')
    expect(healthy.status).toBe(200)
    expect(await healthy.json()).toEqual({ items: [] })
  } finally { await client.dispose() }
})
