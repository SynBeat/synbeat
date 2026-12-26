import {afterEach,describe,expect,it,vi} from 'vitest'
import {mkdtemp,rm,readFile,stat,symlink,link,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {loadHubConnection,loadTrustedHttpOrigins,saveHubConnection,desktopSupportReport,connectionResponse} from './support.js'
const roots:string[]=[]
afterEach(async()=>{await Promise.all(roots.splice(0).map(root=>rm(root,{recursive:true,force:true})))})
async function fixture(){const root=await mkdtemp(join(tmpdir(),'desktop-support-'));roots.push(root);return root}
describe('desktop connection and support export',()=>{
 it('loads explicit HTTP trust and applies it to probe, save, reload and managed configuration',async()=>{
  const root=await fixture(),origin='http://100.64.0.10:18080',restart=vi.fn(),transport=vi.fn(async()=>Response.json({status:'ok',service:'synbeat-hub'}))
  expect(await loadTrustedHttpOrigins(root)).toEqual([])
  await writeFile(join(root,'trusted-hubs.json'),JSON.stringify({version:1,httpOrigins:[origin+'/']}))
  const trustedHttpOrigins=await loadTrustedHttpOrigins(root);expect(trustedHttpOrigins).toEqual([origin])
  const input={root,connection:{origin:'http://127.0.0.1:8000',managed:false},trustedHttpOrigins,signedIn:false,fetch:transport,restart}
  const request=(value:string)=>new Request('synbeat://team/api/desktop/connection',{method:'POST',body:JSON.stringify({origin:value})})
  expect((await connectionResponse(request(origin),{...input,trustedHttpOrigins:[]})).status).toBe(422)
  expect((await connectionResponse(request('http://100.64.0.10:18081'),input)).status).toBe(422);expect(transport).not.toHaveBeenCalled()
  expect((await connectionResponse(request(origin),input)).status).toBe(200);expect(restart).toHaveBeenCalledOnce()
  expect((await loadHubConnection(root,undefined,trustedHttpOrigins)).origin).toBe(origin)
  expect(await loadHubConnection(root,origin,trustedHttpOrigins)).toEqual({origin,managed:true})
  await expect(loadHubConnection(root)).rejects.toThrow()
  expect(transport.mock.calls[0]).toEqual([origin+'/api/hub/health',{redirect:'error',signal:expect.any(AbortSignal)}])
 })
 it('rejects broad, malformed and linked HTTP trust configuration',async()=>{
  const root=await fixture(),path=join(root,'trusted-hubs.json')
  for(const value of ['http://*','http://100.64.0.0/10','http://user:secret@100.64.0.10:18080','https://example.com']){
    await writeFile(path,JSON.stringify({version:1,httpOrigins:[value]}));await expect(loadTrustedHttpOrigins(root)).rejects.toThrow()
  }
  await link(path,join(root,'linked-trust.json'));await expect(loadTrustedHttpOrigins(root)).rejects.toThrow('Unsafe')
 })
 it('persists a normalized Hub without secrets and honors managed configuration',async()=>{
  const root=await fixture();expect((await loadHubConnection(root)).managed).toBe(false)
  await saveHubConnection(root,'https://team.example/');expect(await loadHubConnection(root)).toEqual({origin:'https://team.example',managed:false})
  if(process.platform!=='win32')expect((await stat(join(root,'connection.json'))).mode&0o077).toBe(0)
  expect(await loadHubConnection(root,'https://managed.example')).toEqual({origin:'https://managed.example',managed:true})
  expect(JSON.parse(await readFile(join(root,'connection.json'),'utf8'))).toEqual({version:1,origin:'https://team.example'})
 })
 it('refuses unsafe addresses and linked settings',async()=>{
  const root=await fixture();for(const value of ['http://external.example','https://user:password@team.example','https://team.example/?token=secret'])await expect(saveHubConnection(root,value)).rejects.toThrow()
  const target=join(root,'target');await writeFile(target,'{}');await(process.platform==='win32'?link:symlink)(target,join(root,'connection.json'));await expect(loadHubConnection(root)).rejects.toThrow('Unsafe')
 })
 it('exports only an explicit diagnostic schema without addresses or arbitrary logs',()=>{
  const report=desktopSupportReport({appVersion:'1',electronVersion:'45',nodeVersion:'24',harnesses:['pi','dsh'],packaged:true,origin:'https://private-company.example',signedIn:true,diagnostics:['node-start-failed','secret TOKEN=abc /Users/alice/message','native-start/claude-code/process/EACCES','native-start/codex/lease/TOKEN','native-start/claude-code/secret/ENOENT']})
  expect(report.diagnostics).toEqual(['node-start-failed','native-start/claude-code/process/EACCES']);expect(JSON.stringify(report)).not.toMatch(/private-company|secret|alice|TOKEN/)
  expect(report.connection).toEqual({protocol:'https:',loopback:false,signedIn:true})
 })
 it('probes an explicitly selected Hub without credentials before persisting and restarting',async()=>{
  const root=await fixture(),restart=vi.fn(),transport=vi.fn(async()=>Response.json({status:'ok',service:'synbeat-hub'}))
  const request=new Request('synbeat://team/api/desktop/connection',{method:'POST',body:JSON.stringify({origin:'https://new.example'})})
  const result=await connectionResponse(request,{root,connection:{origin:'https://old.example',managed:false},signedIn:false,fetch:transport,restart})
  expect(result.status).toBe(200);expect(restart).toHaveBeenCalledOnce();expect((await loadHubConnection(root)).origin).toBe('https://new.example')
  expect(transport.mock.calls[0]).toEqual(['https://new.example/api/hub/health',{redirect:'error',signal:expect.any(AbortSignal)}])
 })
 it('refuses authenticated or managed changes and does not save failed probes',async()=>{
  const root=await fixture(),restart=vi.fn(),transport=vi.fn(async()=>Response.json({status:'ok',service:'other'}))
  const request=()=>new Request('synbeat://team/api/desktop/connection',{method:'POST',body:JSON.stringify({origin:'https://new.example'})})
  const input={root,connection:{origin:'https://old.example',managed:false},signedIn:false,fetch:transport,restart}
  expect((await connectionResponse(request(),{...input,signedIn:true})).status).toBe(409)
  expect((await connectionResponse(request(),{...input,connection:{...input.connection,managed:true}})).status).toBe(403)
  expect((await connectionResponse(request(),input)).status).toBe(502)
  expect((await loadHubConnection(root)).origin).toBe('http://127.0.0.1:8000');expect(restart).not.toHaveBeenCalled()
 })
})
