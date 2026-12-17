import { afterEach, expect, it } from 'vitest'
import { request } from 'node:http'
import type { AgentConfig, RelayTurnContext } from '@synbeat/types'
import { DshAcpDriver } from './dsh-acp.js'
import { OpenCodeAcpDriver } from './opencode-acp.js'
import { HermesAcpDriver } from './hermes-acp.js'
import { setRelayDispatcher } from '../relay-dispatcher.js'
import type { AcpClientFactoryOptions } from './acp-client.js'

afterEach(()=>setRelayDispatcher(null))
function invoke(env: NodeJS.ProcessEnv, token=env.SYNBEAT_FOLLOWUP_TOKEN, input:unknown={action:'list'}, tool?:string) {
  return new Promise<{status:number;body:string}>((resolve,reject)=>{
    const req=request({socketPath:env.SYNBEAT_FOLLOWUP_SOCKET,path:'/',method:'POST',headers:{authorization:token!}},res=>{
      let body='';res.on('data',chunk=>{body+=chunk});res.on('end',()=>resolve({status:res.statusCode!,body}));res.on('error',reject)
    })
    req.on('error',reject);req.end(JSON.stringify({callId:'call',input,tool}))
  })
}
it.each((['dsh','opencode','hermes'] as const).flatMap(kind => [undefined,'send_to_agent','manage_team','manage_schedule'].map(tool=>({kind,tool}))))('$kind $tool binds calls to the live turn, refreshes context and rejects stale/forged calls',async ({kind,tool})=>{
  const input = tool === 'send_to_agent' ? {to:'Reviewer',intent:'request',content:'Review the report'} : {action:'list'}
  const result = {ok:true as const,messageId:'m',jobQueued:false,summary:'{"items":[]}'}
  const call = (env:NodeJS.ProcessEnv, token?:string, args:unknown=input) => invoke(env,token,args,tool)
  const calls:Array<{context:RelayTurnContext|undefined;input:unknown}>=[]
  setRelayDispatcher({dispatch:async(context,input)=>{calls.push({context,input});return result}})
  let options!:AcpClientFactoryOptions
  let nativeSessions=0
  const model=kind==='dsh'?JSON.stringify(['synbeat-openai','test-model']):'synbeat/test-model'
  const configOptions=[{id:'model',name:'Model',type:'select' as const,currentValue:model,options:[{value:model,name:'Model'}]}]
  const factory=async(value:AcpClientFactoryOptions)=>{
    options=value
    return {newSession:async()=>({sessionId:'native-'+(++nativeSessions),configOptions}),resumeSession:async()=>({configOptions}),setSessionConfigOption:async()=>({configOptions}),
      prompt:async()=>{expect(await call(value.env)).toEqual({status:200,body:tool?JSON.stringify(result):'{"items":[]}'});return {stopReason:'end_turn' as const}},cancel:async()=>{},closeSession:async()=>{},dispose:async()=>{}}
  }
  const driver=kind==='dsh'?new DshAcpDriver(factory):kind==='opencode'?new OpenCodeAcpDriver(factory):new HermesAcpDriver(factory)
  const agent:AgentConfig={id:'agent',name:'Fixture',harnessKind:kind,llmProvider:'openai',llmModel:'test-model',capabilities:[],createdBy:'owner',createdAt:'',harnessConfig:{kind,apiKey:'fixture',baseUrl:'https://model.example/v1',permissionMode:'default'}}
  const ref=await driver.createSession({agentConfig:agent,workspace:'/tmp',systemSessionId:'host-chat'})
  const context:RelayTurnContext={organizationId:'org',roomId:'first',fromAgentId:'agent',requesterUserId:1,messageId:'message',chainId:'chain',hop:0}
  try {
    expect((await call(options.env)).status).toBe(422)
    expect((await call(options.env,'wrong')).status).toBe(403)
    expect((await call(options.env,undefined,{...input,roomId:'forged'})).status).toBe(422)
    expect(calls).toHaveLength(0)
    await driver.submit(ref,{query:'first',relayContext:context}).result
    await driver.submit(ref,{query:'second',relayContext:{...context,roomId:'second',messageId:'new'}}).result
    expect(calls.map(call=>call.context?.roomId)).toEqual(['first','second'])
    expect((await call(options.env)).status).toBe(422)
    const second=await driver.createSession({agentConfig:agent,workspace:'/tmp',systemSessionId:'another-chat'})
    try {
      await Promise.all([
        driver.submit(ref,{query:'parallel first',relayContext:context}).result,
        driver.submit(second,{query:'parallel second',relayContext:{...context,roomId:'another'}}).result,
      ])
      expect(calls.slice(2).map(call=>call.context?.roomId).sort()).toEqual(['another','first'])
    } finally { await driver.closeSession(second) }
  } finally { await driver.closeSession(ref) }
})
