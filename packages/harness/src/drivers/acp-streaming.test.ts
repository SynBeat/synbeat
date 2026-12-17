import {expect,it} from 'vitest'
import type {AgentConfig,RuntimeStreamEvent} from '@synbeat/types'
import {InMemoryApprovalService} from '../approval-service.js'
import {OpenCodeAcpDriver} from './opencode-acp.js'
import {HermesAcpDriver} from './hermes-acp.js'
import type {AcpClient,AcpClientFactoryOptions} from './acp-client.js'

it.each(['opencode','hermes'] as const)('%s forwards thought and answer chunks before the prompt resolves',async kind=>{
  let options!:AcpClientFactoryOptions,finish!:()=>void,prompting!:()=>void
  const gate=new Promise<void>(resolve=>{finish=resolve}),started=new Promise<void>(resolve=>{prompting=resolve})
  const client:AcpClient={newSession:async()=>({sessionId:'session'}),resumeSession:async()=>({}),setSessionConfigOption:async()=>({configOptions:[]}),
    prompt:async()=>{prompting();await gate;return {stopReason:'end_turn'}},cancel:async()=>{finish()},closeSession:async()=>{},dispose:async()=>{finish()}}
  const factory=async(value:AcpClientFactoryOptions)=>{options=value;return client}
  const driver=kind==='opencode'?new OpenCodeAcpDriver(factory,new InMemoryApprovalService()):new HermesAcpDriver(factory,new InMemoryApprovalService())
  const agent:AgentConfig={id:'agent',name:'Agent',harnessKind:kind,harnessConfig:{kind,apiKey:'fixture',baseUrl:'http://localhost/v1'},llmProvider:'openai-compatible',llmModel:'fixture',capabilities:[],createdBy:'test',createdAt:''}
  const ref=await driver.createSession({agentConfig:agent,workspace:'/tmp/synbeat-streaming-fixture'})
  const handle=driver.submit(ref,{query:'test'}),events:RuntimeStreamEvent[]=[]
  const consume=(async()=>{for await(const event of handle.events)events.push(event)})()
  try{
    await started
    await options.onUpdate({sessionId:ref.id,update:{sessionUpdate:'agent_thought_chunk',content:{type:'text',text:'thinking'}}})
    await options.onUpdate({sessionId:ref.id,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'answer'}}})
    await new Promise(resolve=>setImmediate(resolve))
    expect(events.map(e=>e.type)).toEqual(['run.started','reasoning_delta','text_delta'])
    finish();await consume
    expect(events.at(-1)?.type).toBe('run.completed')
    expect((await handle.result).outputText).toBe('answer')
  }finally{finish();await consume;await driver.closeSession(ref)}
})
