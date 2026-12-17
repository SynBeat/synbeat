import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { executeNativeTool, type NativeToolOperation, type NativeToolApproval } from './nativeToolAuthority.js'
import { LocalToolApprovals } from './localToolApprovals.js'

let root:string,workspace:string,outside:string
const nodeCommand=async(program:string)=>{if(process.platform!=='win32')return "node -e '"+program+"'";const path=join(workspace,'command-fixture.cjs');await writeFile(path,program);return "& '"+process.execPath.replaceAll("'","''")+"' '"+path.replaceAll("'","''")+"'"}
beforeEach(async()=>{root=await realpath(await mkdtemp(join(tmpdir(),'ax-tool-permissions-')));workspace=join(root,'workspace');outside=join(root,'external');await mkdir(workspace);await mkdir(outside)})
afterEach(async()=>{await rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:100})})
const run=(operation:NativeToolOperation,mode:'request'|'auto'|'full'='request',approve:(request:NativeToolApproval,signal:AbortSignal)=>Promise<boolean>=vi.fn(async()=>false),signal=new AbortController().signal)=>executeNativeTool({operation,workspace,readOnly:false,readRoots:[],mode,executable:process.execPath,signal,approve})
describe('device-owner native permissions',()=>{
  it('allows workspace file changes without approvals and blocks a denied outside write',async()=>{
    const approve=vi.fn(async()=>false)
    expect(await run({operation:'write',path:'report.md',content:'inside'},'request',approve)).toEqual({localPath:join(workspace,'report.md')})
    await expect(readFile(join(workspace,'report.md'))).rejects.toMatchObject({code:'ENOENT'})
    expect(approve).not.toHaveBeenCalled()
    const path=join(outside,'report.md')
    await expect(run({operation:'write',path,content:'outside'},'request',approve)).rejects.toThrow('not approved')
    await expect(readFile(path)).rejects.toMatchObject({code:'ENOENT'})
  })
  it('delegates all agent-writable roots back to the sandbox without reading or writing from the owner',async()=>{
    const home=join(root,'sandbox-home');await mkdir(home);await writeFile(join(home,'private.txt'),'local-only')
    const result=await executeNativeTool({operation:{operation:'read',path:join(home,'private.txt')},workspace,readOnly:false,readRoots:[],sandboxWriteRoots:[home],mode:'request',executable:process.execPath,signal:new AbortController().signal,approve:vi.fn(async()=>false)})
    expect(result).toEqual({localPath:join(home,'private.txt')})
    expect(result).not.toHaveProperty('base64')
  })
  it('approves exactly one external operation without opening other directories',async()=>{
    const approve=vi.fn(async()=>true),path=join(outside,'report.md')
    await run({operation:'write',path,content:'approved'},'request',approve)
    expect(await readFile(path,'utf8')).toBe('approved')
    expect(approve).toHaveBeenCalledWith(expect.objectContaining({toolInput:expect.objectContaining({operation:'write',path,content:'approved'})}),expect.any(AbortSignal))
    await expect(run({operation:'write',path:join(outside,'other.md'),content:'no'})).rejects.toThrow('not approved')
  })
  it('auto reviews ordinary reads and new text files but asks for overwrites and credentials',async()=>{
    const approve=vi.fn(async()=>false),path=join(outside,'report.md')
    await run({operation:'write',path,content:'new'},'auto',approve)
    expect((await run({operation:'read',path},'auto',approve)).base64).toBe(Buffer.from('new').toString('base64'))
    expect(approve).not.toHaveBeenCalled()
    await expect(run({operation:'write',path,content:'replace'},'auto',approve)).rejects.toThrow('not approved')
    await writeFile(join(outside,'.env'),'synthetic-secret')
    await expect(run({operation:'read',path:join(outside,'.env')},'auto',approve)).rejects.toThrow('not approved')
    expect(await readFile(path,'utf8')).toBe('new')
  })
  it('treats a workspace symlink into another directory as an external operation',async()=>{
    await symlink(outside,join(workspace,'linked'),process.platform==='win32'?'junction':'dir')
    await expect(run({operation:'write',path:'linked/report.md',content:'no'})).rejects.toThrow('not approved')
    await expect(readFile(join(outside,'report.md'))).rejects.toMatchObject({code:'ENOENT'})
  })
  it('rechecks symlink identity after the owner approves',async()=>{
    await mkdir(join(root,'other'))
    const link=join(workspace,'linked');await symlink(outside,link,process.platform==='win32'?'junction':'dir')
    const approve=vi.fn(async()=>{await rm(link);await symlink(join(root,'other'),link,process.platform==='win32'?'junction':'dir');return true})
    await expect(run({operation:'write',path:'linked/report.md',content:'no'},'request',approve)).rejects.toThrow('changed after authorization')
  })
  it('uses full access for external edits without asking, while retaining exact-match validation',async()=>{
    const path=join(outside,'report.md'),approve=vi.fn(async()=>false);await writeFile(path,'alpha beta')
    await run({operation:'edit',path,edits:[{oldText:'alpha',newText:'gamma'}]},'full',approve)
    expect(await readFile(path,'utf8')).toBe('gamma beta');expect(approve).not.toHaveBeenCalled()
    await expect(run({operation:'edit',path,edits:[{oldText:'missing',newText:'bad'}]},'full',approve)).rejects.toThrow('match exactly once')
  })
  it('requires approval before a computer command and full access can use network and outside files',async()=>{
    const path=join(outside,'command.md'),command=`node -e 'require("fs").writeFileSync(${JSON.stringify(path)},"computer")'`
    const approve=vi.fn(async()=>false)
    await expect(run({operation:'command',command},'request',approve)).rejects.toThrow('did not run')
    await expect(readFile(path)).rejects.toMatchObject({code:'ENOENT'})
    const server=createServer((_req,res)=>res.end('NETWORK_OK'))
    await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve)})
    try{
      const port=(server.address() as {port:number}).port
      const program=`require("fs").writeFileSync(${JSON.stringify(path)},"computer");fetch("http://127.0.0.1:${port}").then(r=>r.text()).then(console.log)`
      const result=await run({operation:'command',command:await nodeCommand(program)},'full',approve)
      expect(result.output).toContain('NETWORK_OK');expect(await readFile(path,'utf8')).toBe('computer')
      expect(approve).toHaveBeenCalledTimes(1)
    }finally{await new Promise<void>(resolve=>server.close(()=>resolve()))}
  },15000)
  it('cancels pending owner approval without performing the file operation',async()=>{
    const pending=new LocalToolApprovals(),controller=new AbortController(),path=join(outside,'report.md')
    const operation=run({operation:'write',path,content:'no'},'request',(input,signal)=>pending.request('session',input,signal),controller.signal)
    await vi.waitFor(()=>expect(pending.list()).toHaveLength(1))
    const id=pending.list()[0].id;controller.abort()
    await expect(operation).rejects.toThrow('not approved');expect(pending.list()).toHaveLength(0)
    expect(()=>pending.decide(id,'approved')).toThrow('ended')
    await expect(readFile(path)).rejects.toMatchObject({code:'ENOENT'})
  })
  it('stops an approved computer command before cancellation completes',async()=>{
    const path=join(outside,'heartbeat.log'),controller=new AbortController()
    const program=`setInterval(()=>require("fs").appendFileSync(${JSON.stringify(path)},"x"),20)`
    const command=run({operation:'command',command:await nodeCommand(program)},'full',vi.fn(async()=>false),controller.signal)
    const settled=command.catch(error=>error)
    await vi.waitFor(async()=>expect((await readFile(path,'utf8')).length).toBeGreaterThan(0),{timeout:15000})
    controller.abort();expect(await settled).toMatchObject({name:'AbortError'})
    const stopped=(await readFile(path)).length
    await new Promise(resolve=>setTimeout(resolve,100))
    expect((await readFile(path)).length).toBe(stopped)
  })
})
