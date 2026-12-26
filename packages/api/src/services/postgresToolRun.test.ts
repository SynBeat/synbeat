import {describe,expect,it,vi} from 'vitest'
import {createHash} from 'node:crypto'
import {parseRemoteToolCall,remoteToolCallJson,type RemoteToolCall,type RemoteToolResult} from '@synbeat/types'
import {closePostgresToolRun,createPostgresToolRun,PostgresToolCreationCancelled} from './postgresToolRun.js'
import {PostgresToolOpeningFailed} from './postgresToolOpening.js'

vi.mock('@synbeat/security',()=>({encodeRunGrantCapability:()=> 'test-capability'}))

describe('PostgreSQL tool creation cancellation cleanup',()=> {
  it.each(['authorization revoked','lease changed','cleanup unconfirmed','revocation failed'])('handles acquisition cancellation without hiding cleanup failures: %s',async message=> {
    let rejectOpening!:(error:unknown)=>void
    const opening=new Promise<never>((_,reject)=>{rejectOpening=reject})
    const abort=new AbortController(),receipt={id:'call',digest:'digest'}
    const call={operation:{operation:'write'}}
    const store={inspect:vi.fn(async()=>{}),revoke:vi.fn(async()=>{}),reserve:vi.fn(async()=>({receipt,call})),
      interrupt:vi.fn(async()=>({version:1,...receipt,status:'denied'})),dispatch:vi.fn()}
    const open=vi.fn(()=>opening)
    const run=await createPostgresToolRun({authorization:{checkActive:async()=>({store,grant:{payloadDigest:'digest',payload:{expiresAt:new Date(Date.now()+60000).toISOString(),toolExecution:{scope:{}},workspace:{access:'write'},network:{}}},context:{jobId:'job',attempt:1}})},grant:{},lease:{jobId:'job',attempt:1},signal:abort.signal,open} as unknown as Parameters<typeof createPostgresToolRun>[0])
    const executing=run.execute(call as never)
    await vi.waitFor(()=>expect(open).toHaveBeenCalledOnce())
    abort.abort()
    const failure=new Error(message)
    if(message==='revocation failed') store.revoke.mockRejectedValueOnce(failure)
    rejectOpening(message==='cleanup unconfirmed'?failure:new PostgresToolOpeningFailed(failure))
    await expect(executing).resolves.toMatchObject({status:'denied'})
    if(message==='cleanup unconfirmed'||message==='revocation failed') await expect(run.close()).rejects.toBe(failure)
    else await expect(run.close()).resolves.toBeUndefined()
    expect(store.dispatch).not.toHaveBeenCalled()
    expect(store.revoke).toHaveBeenCalledOnce()
  })
  function fixture(revoke=vi.fn(async()=>{})) {
    const abort=new AbortController(),open=vi.fn()
    const store={inspect:vi.fn(async()=>{abort.abort()}),revoke}
    const input={authorization:{checkActive:vi.fn(async()=>({store,
      grant:{payloadDigest:'digest',payload:{expiresAt:new Date(Date.now()+60000).toISOString()}},
      context:{jobId:'job',attempt:1}}))},grant:{},lease:{jobId:'job',attempt:1},signal:abort.signal,open}
    return {store,open,work:createPostgresToolRun(input as unknown as Parameters<typeof createPostgresToolRun>[0])}
  }

  it('confirms cleanup when shutdown arrives during creation without opening a sandbox',async()=> {
    const {work,store,open}=fixture()
    await expect(work).rejects.toBeInstanceOf(PostgresToolCreationCancelled)
    await expect(closePostgresToolRun(work)).resolves.toBeUndefined()
    expect(store.revoke).toHaveBeenCalledOnce()
    expect(open).not.toHaveBeenCalled()
  })

  it('retains a failed grant revocation as a real cleanup failure',async()=> {
    const error=new Error('revoke failed')
    const {work,open}=fixture(vi.fn(async()=>{throw error}))
    await expect(closePostgresToolRun(work)).rejects.toBe(error)
    expect(open).not.toHaveBeenCalled()
  })

  it('does not suppress ordinary creation failures with the same message',async()=> {
    const error=new Error('Tool execution was cancelled.')
    await expect(closePostgresToolRun(Promise.reject(error))).rejects.toBe(error)
  })

  it('closes or releases an established tool run and propagates cleanup failures',async()=> {
    const run={close:vi.fn(async()=>{}),release:vi.fn(async()=>{})}
    await closePostgresToolRun(Promise.resolve(run),true)
    expect(run.release).toHaveBeenCalledOnce()
    expect(run.close).not.toHaveBeenCalled()
    const error=new Error('sandbox removal failed')
    run.close.mockRejectedValueOnce(error)
    await expect(closePostgresToolRun(Promise.resolve(run))).rejects.toBe(error)
  })
})

describe('PostgreSQL cloud tool call records',()=> {
  const call:RemoteToolCall=parseRemoteToolCall({version:1,id:'call-1',scope:{organizationId:'org',userId:'user',agentId:'agent',sessionId:'session',runId:'run',
    nodeId:'cloud-sandbox:workspace',nodeEpoch:'1',consentId:'consent',workspaceRef:'workspace'},deadlineAt:Date.now()+60_000,
    operation:{operation:'mcp',action:'call',serverId:'docs',tool:'search',argumentsJson:'{}'}})
  const digest=createHash('sha256').update(remoteToolCallJson(call)).digest('hex')
  function fixture(result:RemoteToolResult){
    const receipt={id:call.id,digest}
    const store={inspect:vi.fn(async()=>{}),revoke:vi.fn(async()=>{}),reserve:vi.fn(async()=>({receipt,call})),dispatch:vi.fn(async()=>{}),
      finish:vi.fn(async()=>result),interrupt:vi.fn(async()=>result)}
    const channel={execute:vi.fn(async()=>result),close:vi.fn(async()=>{}),release:vi.fn(async()=>{})}
    const payload={expiresAt:new Date(Date.now()+60_000).toISOString(),toolExecution:{scope:{}},workspace:{access:'write'},network:{}}
    const input={authorization:{checkActive:vi.fn(async()=>({store,grant:{payloadDigest:'digest',payload},context:{jobId:'job',attempt:1}}))},
      grant:{},lease:{jobId:'job',attempt:1},open:vi.fn(async()=>channel)}
    return {store,channel,input}
  }
  it('records a failed MCP call with its step and server, and no address',async()=>{
    const info=vi.spyOn(console,'info').mockImplementation(()=>{})
    try{
      // Before this log an MCP server that never answered left a trace only in the database.
      const {channel,input}=fixture({version:1,id:call.id,digest,status:'denied',error:'MCP connection or discovery failed; no tool call was dispatched.'})
      const run=await createPostgresToolRun(input as unknown as Parameters<typeof createPostgresToolRun>[0])
      try{await expect(run.execute(call)).resolves.toMatchObject({status:'denied'})}finally{await run.close()}
      expect(channel.execute).toHaveBeenCalledOnce()
      expect(info).toHaveBeenCalledWith('[postgres-cloud-mcp]',expect.objectContaining({jobId:'job',attempt:1,action:'call',server:'docs',status:'denied'}))
      const recorded=JSON.stringify(info.mock.calls.filter(args=>args[0]==='[postgres-cloud-mcp]'))
      expect(recorded).not.toContain('http')
    }finally{info.mockRestore()}
  })
  it('stays quiet about an MCP call that answers quickly, unless diagnostics are on',async()=>{
    const info=vi.spyOn(console,'info').mockImplementation(()=>{})
    try{
      const {input}=fixture({version:1,id:call.id,digest,status:'completed',output:'{"content":[]}'})
      const run=await createPostgresToolRun(input as unknown as Parameters<typeof createPostgresToolRun>[0])
      try{await expect(run.execute(call)).resolves.toMatchObject({status:'completed',output:'{"content":[]}'})}finally{await run.close()}
      expect(info.mock.calls.some(args=>args[0]==='[postgres-cloud-mcp]')).toBe(false)
    }finally{info.mockRestore()}
  })
})
