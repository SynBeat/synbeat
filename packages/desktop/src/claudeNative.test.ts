import { it, expect, describe, vi, afterEach } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync, existsSync, rmSync, linkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { launchOwnedCLI } from './codexNativeProcess.js'
import { ClaudeInstallation, claudeActivity, claudeHistoryQuery, claudeRunner, openClaudeStream, claudeMcp, checkedPath } from './claudeNative.js'
import { LocalRuntimeApprovals } from './localToolApprovals.js'

async function runClaudeStream(turn:Parameters<typeof claudeMcp>[0],executable:string,cwd:string,sessionId:string,resume:boolean) {
  const worker=await openClaudeStream(executable,cwd,sessionId,resume)
  try{return await worker.run(turn)}finally{await worker.close()}
}

async function invoke(turn: Parameters<typeof claudeMcp>[0], name:string, args:Record<string,string>) {
  const response=await claudeMcp(turn,{id:1,method:'tools/call',params:{name,arguments:args}}) as {result:{isError?:boolean,content:{text:string}[]}}
  if(response.result.isError)throw Error('Denied')
  return response.result.content[0].text
}
vi.mock('./codexNativeProcess.js',()=>({launchOwnedCLI:vi.fn()}))

describe('Claude stream protocol',()=>{
  it('sends two messages through one initialized process and stops on an idle tool call',async()=>{
    const stdin=new PassThrough(),stdout=new PassThrough(),stop=vi.fn(async()=>{})
    const frames:any[]=[]
    const emit=(frame:unknown)=>stdout.write(JSON.stringify(frame)+'\n')
    stdin.on('data',chunk=>{
      const frame=JSON.parse(String(chunk));frames.push(frame)
      if(frame.type==='control_request')emit({type:'control_response',response:{request_id:frame.request_id,subtype:'success'}})
      else if(frame.type==='user')emit({type:'result',session_id:'chat',subtype:'success',result:frame.message.content.split('\n').at(-1)})
    })
    vi.mocked(launchOwnedCLI).mockResolvedValueOnce({stdin,stdout,stop,exited:new Promise(()=>{})} as unknown as Awaited<ReturnType<typeof launchOwnedCLI>>)
    for(const variable of ['HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','NO_PROXY']) {
      vi.stubEnv(variable,undefined)
      vi.stubEnv(variable.toLowerCase(),undefined)
    }
    const worker=await openClaudeStream('fixture','empty','chat',false,undefined,'http://localhost:8888')
    expect(vi.mocked(launchOwnedCLI).mock.calls.at(-1)![0].env).toMatchObject({HTTPS_PROXY:'http://localhost:8888',NO_PROXY:'localhost,127.0.0.1,::1'})
    const first=fixture(),second=fixture()
    await expect(worker.run({...first.turn,query:'one'})).resolves.toBe('one')
    expect(frames[1].message.content).toContain(JSON.stringify(basename(first.turn.binding.workspace)))
    expect(frames[1].message.content).not.toContain(first.turn.binding.workspace)
    first.signal.abort()
    await expect(worker.run({...second.turn,query:'two'})).resolves.toBe('two')
    expect(frames.map(f=>f.type)).toEqual(['control_request','user','user'])
    emit({type:'control_request',request_id:'unexpected',request:{subtype:'mcp_message',server_name:'synbeat',message:{method:'tools/call'}}})
    await vi.waitFor(()=>expect(stop).toHaveBeenCalledOnce())
    await expect(worker.run(second.turn)).rejects.toThrow()
    await worker.close()
  })
  it('checks full Claude IDs, including idle terminals and blocked background sessions',()=>{
    const id='abcdef01-1234-4123-8123-444444444444',other='abcdef02-1234-4123-8123-444444444444'
    expect(claudeActivity('[]')(id)).toBe(false)
    expect(claudeActivity(JSON.stringify([{kind:'interactive',status:'idle',sessionId:id.toUpperCase()}]))(id)).toBe(true)
    expect(claudeActivity(JSON.stringify([{kind:'background',state:'blocked',sessionId:id}]))(id)).toBe(true)
    expect(claudeActivity(JSON.stringify([{id,name:id,sessionId:other}]))(id)).toBe(false)
    const partial=claudeActivity(JSON.stringify([{id},{sessionId:other}]))
    expect(partial(id)).toBeNull()
    expect(partial(other)).toBe(true)
    expect(()=>claudeActivity('{}')).toThrow()
  })
  it('distinguishes unsupported activity checks from cancellation',async()=>{
    const install=new ClaudeInstallation()
    const signal=new AbortController()
    const activity=await install.activity(join(tmpdir(),'nonexistent-cli-for-test','claude'),tmpdir(),signal.signal)
    expect(activity('any')).toBeNull()
    signal.abort()
    await expect(install.activity('unused',tmpdir(),signal.signal)).rejects.toMatchObject({name:'AbortError'})
  })
  it.each([true,null] as const)('does not submit a resumed turn when activity is %s',async busy=>{
    const {turn}=fixture()
    const leaseRoot=mkdtempSync(join(tmpdir(),'synbeat-test-lease-'));roots.push(leaseRoot)
    const install=new ClaudeInstallation()
    vi.spyOn(install,'inspect').mockResolvedValue({executable:'fixture',binaryDigest:turn.grant.binaryDigest} as Awaited<ReturnType<typeof install.inspect>>)
    const id='15151515-1234-4132-8234-151515151515'
    const check=vi.fn(()=>busy)
    vi.spyOn(install,'activity').mockResolvedValue(check)
    turn.previous={type:'claude-code',id,metadata:{projectScoped:true}}
    const before=vi.mocked(launchOwnedCLI).mock.calls.length
    await expect(claudeRunner(install,leaseRoot)(turn)).rejects.toThrow(busy?'Claude session in use':'Claude session activity unknown')
    expect(check).toHaveBeenCalledWith(id)
    expect(launchOwnedCLI).toHaveBeenCalledTimes(before)
    expect(turn.writing).not.toHaveBeenCalled()
  })
  it('keeps startup stage and system error code without logging paths or arguments',async()=>{
    const {turn}=fixture()
    const leaseRoot=mkdtempSync(join(tmpdir(),'synbeat-test-lease-'));roots.push(leaseRoot)
    const install=new ClaudeInstallation(),diagnostic=vi.fn()
    vi.spyOn(install,'inspect').mockResolvedValue({executable:'fixture',binaryDigest:turn.grant.binaryDigest} as Awaited<ReturnType<typeof install.inspect>>)
    vi.mocked(launchOwnedCLI).mockRejectedValueOnce(Object.assign(Error('secret path and arguments'),{code:'EACCES'}))
    await expect(claudeRunner(install,leaseRoot,diagnostic)(turn)).rejects.toMatchObject({publicCode:'native-tool/claude-code/start'})
    expect(diagnostic.mock.calls).toEqual([['native-start/claude-code/process/EACCES']])
  })
  it('stops before launching a new Claude stream if login changed after preparation',async()=>{
    const {turn}=fixture()
    const leaseRoot=mkdtempSync(join(tmpdir(),'synbeat-test-lease-'));roots.push(leaseRoot)
    const install=new ClaudeInstallation()
    vi.spyOn(install,'inspect').mockResolvedValue({executable:'fixture',binaryDigest:turn.grant.binaryDigest,credentialGeneration:2} as Awaited<ReturnType<typeof install.inspect>>)
    const before=vi.mocked(launchOwnedCLI).mock.calls.length
    await expect(claudeRunner(install,leaseRoot)(turn)).rejects.toThrow('Claude Code changed')
    expect(launchOwnedCLI).toHaveBeenCalledTimes(before)
  })
  it.each(['new','resume','legacy','unattended','continued','revoked'])('runs a %s Claude chat in the correct project and keeps the launcher separate',async mode=>{
    const {turn}=fixture()
    const leaseRoot=mkdtempSync(join(tmpdir(),'synbeat-test-lease-'));roots.push(leaseRoot)
    const install=new ClaudeInstallation()
    const activity=vi.spyOn(install,'activity').mockResolvedValue(()=>false)
    const inspect=vi.spyOn(install,'inspect')
    inspect.mockResolvedValue({executable:'fixture',binaryDigest:turn.grant.binaryDigest} as Awaited<ReturnType<typeof install.inspect>>)
    const previousId='14141414-1234-4132-8234-141414141414'
    if(mode!=='new')turn.previous={type:'claude-code',id:previousId,...(mode!=='legacy'?{metadata:{projectScoped:true}}:{})}
    const native=mode==='unattended'||mode==='continued'
    if(native)turn.binding.unattended='full'
    if(mode==='continued'||mode==='revoked')turn.previous!.metadata!.lastToolSet='native'
    if(mode==='unattended')turn.query='请检查进程号'
    turn.saveSession=vi.fn()
    const stdin=new PassThrough(),stdout=new PassThrough()
    const exited=new Promise<void>(resolve=>stdin.once('finish',resolve))
    const submitted:string[]=[]
    stdin.on('data',chunk=>{
      const frame=JSON.parse(String(chunk))
      if(frame.type==='user')submitted.push(frame.message.content)
      stdout.write(JSON.stringify(frame.type==='control_request'
        ?{type:'control_response',response:{request_id:frame.request_id,subtype:'success'}}
        :{type:'result',session_id:frame.session_id,subtype:'success',result:'done'})+'\n')
    })
    let policy=''
    vi.mocked(launchOwnedCLI).mockImplementationOnce(async(_options,args)=>{
      const index=args.indexOf('--append-system-prompt-file')
      if(index>=0)policy=readFileSync(args[index+1],'utf8')
      return {stdin,stdout,stop:async()=>{},exited} as unknown as Awaited<ReturnType<typeof launchOwnedCLI>>
    })
    await expect(claudeRunner(install,leaseRoot)(turn)).resolves.toBe('done')
    const [options,args]=vi.mocked(launchOwnedCLI).mock.calls.at(-1)!
    expect(activity).toHaveBeenCalledTimes(mode==='new'?0:1)
    expect(options.cwd===turn.binding.workspace).toBe(mode!=='legacy')
    expect(args).toContain(mode==='new'?'--session-id':'--resume')
    expect(args.includes('--append-system-prompt-file')).toBe(mode!=='legacy')
    expect(submitted).toHaveLength(1)
    if(mode!=='legacy')expect(claudeHistoryQuery(submitted[0])).toBe(turn.query)
    if(mode==='unattended')expect(submitted[0]).toContain('确认了“无人值守”')
    else if(mode==='revoked')expect(submitted[0]).toContain('Request approval mode is active')
    else if(mode!=='legacy')expect(submitted[0]).toBe(turn.query)
    if(native){
      expect(args).toContain('bypassPermissions')
      expect(args).not.toContain('--tools')
      expect(policy).toContain('including Bash')
      expect(policy).not.toContain('Use only the SynBeat workspace tools')
    }else{
      expect(args[args.indexOf('--tools')+1]).toBe('')
      expect(args).not.toContain('bypassPermissions')
      if(mode!=='legacy')expect(policy).toContain('Use only the SynBeat workspace tools')
    }
    expect(existsSync(join(turn.binding.workspace,'launch.json'))).toBe(false)
    expect(existsSync(join(turn.binding.workspace,'instructions.txt'))).toBe(false)
    expect(turn.saveSession).toHaveBeenCalledWith({type:'claude-code',id:mode==='new'?expect.any(String):previousId,
      ...(mode!=='legacy'?{metadata:{projectScoped:true,...(native?{lastToolSet:'native'}:{})}}:{})})
  })
  it('lets a completed linked CLI finish writing the transcript before stopping the process',async()=>{
    const stdin=new PassThrough(),stdout=new PassThrough(),turn=fixture(false).turn
    let flushed=false
    const exited=new Promise<void>(resolve=>stdin.once('finish',()=>setImmediate(()=>{flushed=true;resolve()})))
    const stop=vi.fn(async()=>{expect(flushed).toBe(true)})
    stdin.on('data',chunk=>{
      const frame=JSON.parse(String(chunk))
      stdout.write(JSON.stringify(frame.type==='control_request'
        ?{type:'control_response',response:{request_id:frame.request_id,subtype:'success'}}
        :{type:'result',session_id:'separate',subtype:'success',result:'done'})+'\n')
    })
    vi.mocked(launchOwnedCLI).mockResolvedValueOnce({stdin,stdout,stop,exited} as unknown as Awaited<ReturnType<typeof launchOwnedCLI>>)
    const worker=await openClaudeStream('fixture',turn.binding.workspace,'separate',true,{promptFile:'instructions.txt',forkFrom:'original'})
    const args=vi.mocked(launchOwnedCLI).mock.calls.at(-1)![1]
    expect(args.slice(-5)).toEqual(['--resume','original','--fork-session','--session-id','separate'])
    await expect(worker.run(turn)).resolves.toBe('done')
    await worker.close()
    expect(stop).toHaveBeenCalledOnce()
    expect(flushed).toBe(true)
  })
  it('continues the same stream after an approved read misses, including when the MCP id is reused',async()=>{
    const f=fixture(false)
    writeFileSync(f.file,'sample')
    const stdin=new PassThrough(),stdout=new PassThrough(),stop=vi.fn(async()=>{})
    const send=(frame:unknown)=>stdout.write(JSON.stringify(frame)+'\n')
    const read=(path:string)=>send({type:'control_request',request_id:path,request:{
      subtype:'mcp_message',server_name:'synbeat',message:{id:1,method:'tools/call',params:{name:'read',arguments:{path}}}}})
    const results:any[]=[]
    stdin.on('data',chunk=>{
      const frame=JSON.parse(String(chunk))
      if(frame.type==='control_request')send({type:'control_response',response:{request_id:frame.request_id,subtype:'success'}})
      else if(frame.type==='user'){
        const line=Buffer.from(JSON.stringify({type:'assistant',message:{content:[{type:'text',text:'先读取'},{type:'thinking',text:'internal'}]}})+'\n')
        const split=line.indexOf('先')+1
        stdout.write(line.subarray(0,split));stdout.write(line.subarray(split))
        read('missing.txt')
      }
      else{
        results.push(frame.response.response.mcp_response.result)
        if(results.length===1)read('hello.txt')
        else{
          send({type:'stream_event',event:{delta:{type:'text_delta',text:'do'}}})
          send({type:'assistant',message:{content:[{type:'text',text:'done'}]}})
          send({type:'result',session_id:'chat',subtype:'success',result:'done'})
        }
      }
    })
    vi.mocked(launchOwnedCLI).mockResolvedValueOnce({stdin,stdout,stop,exited:new Promise<void>(resolve=>stdin.once('finish',resolve))} as unknown as Awaited<ReturnType<typeof launchOwnedCLI>>)
    const result=runClaudeStream(f.turn,'fixture',f.turn.binding.workspace,'chat',true)
    for(const path of ['missing.txt','hello.txt']){
      const request=await f.pending()
      expect(request.toolInput).toMatchObject({path})
      await f.approvals.approve(request.id)
    }
    await expect(result).resolves.toBe('done')
    expect(results[0]).toMatchObject({isError:true,content:[{text:expect.stringContaining('File not found')}]})
    expect(results[1].content[0].text).toBe('sample')
    const events=vi.mocked(f.turn.emit).mock.calls.map(([event])=>event)
    expect(events.filter(e=>e.type==='text_delta').map(e=>e.delta)).toEqual(['先读取','do','ne'])
    const calls=events.filter(e=>e.type==='tool_result')
    expect(calls.map(e=>e.isError)).toEqual([true,false])
    expect(calls[0].toolCallId).not.toBe(calls[1].toolCallId)
  })
  it('identifies a rejected Claude turn without leaking raw diagnostics or sending twice',async()=>{
    const f=fixture(false),stdin=new PassThrough(),stdout=new PassThrough()
    const send=(frame:unknown)=>stdout.write(JSON.stringify(frame)+'\n')
    let sent=0
    stdin.on('data',chunk=>{
      const frame=JSON.parse(String(chunk))
      if(frame.type==='control_request')send({type:'control_response',response:{request_id:frame.request_id,subtype:'success'}})
      if(frame.type==='user'){
        sent++
        send({type:'assistant',error:'rate_limit'})
        send({type:'result',session_id:'chat',is_error:true,subtype:'success',result:'sensitive cli details'})
      }
    })
    vi.mocked(launchOwnedCLI).mockResolvedValueOnce({stdin,stdout,stop:async()=>{},exited:Promise.resolve()} as unknown as Awaited<ReturnType<typeof launchOwnedCLI>>)
    await expect(runClaudeStream(f.turn,'fixture',f.turn.binding.workspace,'chat',true)).rejects.toMatchObject({reason:'rate-limit',message:'Claude turn failed'})
    expect(sent).toBe(1)
  })
  it.each([true,false])('restricts permissions and validates result session (matches=%s)',async matches=>{
    const f=fixture(false)
    const stdin=new PassThrough(),stdout=new PassThrough(),stop=vi.fn(async()=>{})
    const send=(frame:unknown)=>stdout.write(JSON.stringify(frame)+'\n')
    const frames:any[]=[]
    stdin.on('data',chunk=>{
      const frame=JSON.parse(String(chunk))
      frames.push(frame)
      if(frame.type==='control_request'){
        send({type:'control_response',response:{request_id:frame.request_id,subtype:'success'}})
      }else if(frame.type==='user'){
        send({type:'control_request',request_id:'shell',request:{subtype:'can_use_tool',tool_name:'Bash',input:{}}})
      }else{
        send({type:'result',session_id:matches?'chat':'other',subtype:'success',result:'done'})
      }
    })
    vi.mocked(launchOwnedCLI).mockResolvedValueOnce({stdin,stdout,stop,exited:Promise.resolve()} as unknown as Awaited<ReturnType<typeof launchOwnedCLI>>)
    const result=runClaudeStream(f.turn,'fixture',f.turn.binding.workspace,'chat',true)
    if(matches)await expect(result).resolves.toBe('done')
    else await expect(result).rejects.toThrow('Claude turn failed')
    expect(frames.at(-1).response.response.behavior).toBe('deny')
    expect(vi.mocked(launchOwnedCLI).mock.calls.at(-1)?.[1]).toContain('--resume')
    expect(stop).toHaveBeenCalledOnce()
  })
})

const roots:string[]=[]
afterEach(()=>{ vi.unstubAllEnvs();for(const path of roots.splice(0))rmSync(path,{recursive:true,force:true}) })
function fixture(write=true){
  const workspace=realpathSync(mkdtempSync(join(tmpdir(),'claude-files-')))
  roots.push(workspace)
  const signal=new AbortController()
  const approvals=new LocalRuntimeApprovals('chat')
  const writing=vi.fn()
  const turn={emit:vi.fn(),signal:signal.signal,approvals,writing,query:'test',binding:{workspace,instructions:''},
    grant:{systemSessionId:'chat',permissionMode:write?'workspace-write':'read-only'},check:async()=>{signal.signal.throwIfAborted()}} as unknown as Parameters<typeof claudeMcp>[0]
  const run=()=>invoke(turn,'write',{path:'hello.txt',content:'OK'})
  const pending=async()=>{
    await vi.waitFor(async()=>expect(await approvals.getPendingRequests('chat')).toHaveLength(1))
    return (await approvals.getPendingRequests('chat'))[0]
  }
  return {turn,approvals,writing,run,signal,pending,file:join(workspace,'hello.txt')}
}
describe('Claude Code private file actions',()=>{
  it('requires the matching approval, then writes only the approved text',async()=>{
    const f=fixture(),done=f.run(),request=await f.pending()
    expect(f.approvals.decide(request.id,'other','approved')).toBe(false)
    expect(existsSync(f.file)).toBe(false)
    expect(request.toolInput).toEqual({path:'hello.txt',content:'OK'})
    expect(f.approvals.decide(request.id,request.actionDigest,'approved')).toBe(true)
    await expect(done).resolves.toBe('Saved')
    expect(readFileSync(f.file,'utf8')).toBe('OK')
  })
  it.each(['missing','directory','declined','linked'])('returns a recoverable MCP error for %s, then accepts the next approved read',async mode=>{
    const f=fixture(false)
    writeFileSync(f.file,'sample')
    if(mode==='linked')linkSync(f.file,f.file+'.link')
    const path=mode==='missing'?'absent.txt':mode==='directory'?'folder':'hello.txt'
    if(mode==='directory')mkdirSync(join(f.turn.binding.workspace,path))
    const done=claudeMcp(f.turn,{id:2,method:'tools/call',params:{name:'read',arguments:{path}}})
    const request=await f.pending()
    if(mode==='declined')await f.approvals.reject(request.id)
    else await f.approvals.approve(request.id)
    const reply=await done as {result:{isError:boolean;content:{text:string}[]}}
    expect(reply.result.isError).toBe(true)
    expect(reply.result.content[0].text).not.toContain(f.turn.binding.workspace)
    expect(reply.result.content[0].text).toMatch(/not found|regular file|declined|linked/)
    if(mode==='linked')rmSync(f.file+'.link')
    const next=invoke(f.turn,'read',{path:'./hello.txt'})
    await f.approvals.approve((await f.pending()).id)
    expect(await next).toBe('sample')
  })
  it('reads large files in separately approved UTF-8 chunks, preserving byte boundaries',async()=>{
    const f=fixture(false)
    writeFileSync(f.file,'a'.repeat(65535)+'完结')
    const first=invoke(f.turn,'read',{path:'hello.txt'})
    await f.approvals.approve((await f.pending()).id)
    expect(await first).toContain('offset 65535')
    const second=claudeMcp(f.turn,{id:3,method:'tools/call',params:{name:'read',arguments:{path:'hello.txt',offset:65535}}})
    const approval=await f.pending()
    expect(approval.toolInput).toEqual({path:'hello.txt',offset:65535})
    await f.approvals.approve(approval.id)
    expect(await second).toMatchObject({result:{content:[{text:'完结'}]}})
  })
  it.skipIf(process.platform!=='win32')('accepts Windows file casing resolved by the filesystem',async()=>{
    const f=fixture(false)
    writeFileSync(f.file,'sample')
    const read=invoke(f.turn,'read',{path:'HELLO.TXT'})
    await f.approvals.approve((await f.pending()).id)
    expect(await read).toBe('sample')
  })
  it('checks authorization again before releasing a read to the model',async()=>{
    const f=fixture(false)
    writeFileSync(f.file,'sample')
    const check=vi.spyOn(f.turn,'check')
    const done=invoke(f.turn,'read',{path:'hello.txt'}),pending=await f.pending()
    check.mockClear()
    await f.approvals.approve(pending.id)
    await expect(done).resolves.toBe('sample')
    expect(check).toHaveBeenCalledTimes(2)
  })
  it.each([['grep','sample','hello.txt:1'],['glob','**/*.txt','hello.txt'],['check_js','','Syntax OK']])('approves %s',async(name,pattern,expected)=>{
    const f=fixture(false)
    writeFileSync(f.file,'sample')
    const done=invoke(f.turn,name,pattern?{path:'.',pattern}:{path:'hello.txt'})
    await f.approvals.approve((await f.pending()).id)
    await expect(done).resolves.toContain(expected)
  })
  it.each([true,false])('closes the tool immediately on revoked access even if the approved file is missing (exists=%s)',async exists=>{
    const f=fixture(false)
    if(exists)writeFileSync(f.file,'private')
    const done=invoke(f.turn,'read',{path:'hello.txt'})
    const pending=await f.pending()
    vi.spyOn(f.turn,'check').mockResolvedValueOnce(f.turn.binding).mockRejectedValueOnce(Error('revoked'))
    const failed=expect(done).rejects.toThrow('revoked')
    await f.approvals.approve(pending.id)
    await failed
    const results=vi.mocked(f.turn.emit).mock.calls.map(([event])=>event).filter(e=>e.type==='tool_result')
    expect(results).toEqual([expect.objectContaining({isError:true,content:expect.stringContaining('authorization')})])
  })
  it.each(['cancel','reject','hardlink'])('does not write after %s',async mode=>{
    const f=fixture(),done=f.run(),pending=await f.pending()
    const failed=expect(done).rejects.toThrow()
    if(mode==='cancel') f.signal.abort()
    else if(mode==='reject') await f.approvals.reject(pending.id)
    else {
      writeFileSync(f.file,'old')
      linkSync(f.file,f.file+'.other')
      await f.approvals.approve(pending.id)
    }
    await failed
    expect(f.writing).not.toHaveBeenCalled()
    expect(await f.approvals.getPendingRequests('chat')).toEqual([])
  })
  it('does not request write approval on a read-only directory',async()=>{
    const f=fixture(false)
    await expect(f.run()).rejects.toThrow('Denied')
    expect(await f.approvals.getPendingRequests('chat')).toHaveLength(0)
  })
  it.each(['../x','/etc/passwd','C:/x','x/../y','.git/config','x/.env','NUL','a:b','a\\b'])('blocks %s',path=>{
    expect(()=>checkedPath(tmpdir(),path)).toThrow()
  })
})
