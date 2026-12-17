import { approvalRequests, closeDatabase, getDatabase, getRawDatabase, initDatabase, runGrants, runs, sessions } from '@synbeat/core'
import { encodeRunGrantCapability, sandboxApprovalPolicy } from '@synbeat/security'
import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import { eq } from 'drizzle-orm'
import https from 'node:https'
import http from 'node:http'
import { spawn, execFileSync } from 'node:child_process'
import { mkdtempSync,readFileSync,rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach,beforeEach,describe,expect,it,vi } from 'vitest'
import { createEgressRoutes } from './egress.js'
import { issueRunGrant } from '../security/runGrant.js'
import { PersistentApprovalService } from '../services/persistentApprovalService.js'
import { savePrivatePermissionMode } from '../services/privatePermissionMode.js'
import { ExecutorEgressBridge } from '../../../runtime-executor/src/egressBridge.js'
import { createEgressHandlers,hubEgressControl } from '../../../../deploy/egress-proxy.mjs'

const cleanup=[]
beforeEach(()=>{closeDatabase();initDatabase(':memory:')})
afterEach(async()=>{await Promise.all(cleanup.splice(0).reverse().map(fn=>fn()));vi.unstubAllEnvs();closeDatabase()})
async function bind(server){await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));cleanup.push(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections?.()}));return server.address().port}
async function until(check){for(let i=0;i<200;i++){if(await check())return;await new Promise(resolve=>setTimeout(resolve,5))}throw new Error('condition timed out')}
function curl(target,extra=[]){
  const child=spawn('curl',['--silent','--show-error','--fail','--max-time','10',...extra,target],{env:process.env})
  let stdout='',stderr='';child.stdout.on('data',c=>stdout+=c);child.stderr.on('data',c=>stderr+=c)
  cleanup.push(()=>child.kill())
  const result=new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',code=>resolve({code,stdout,stderr}))})
  result.cancel=()=>child.kill()
  return result
}
describe('cloud command public-network chain',()=>{
  it.each(['request','auto','full'].flatMap(mode => [['pi', mode], ['tools-only', mode]]))('runs %s through the TLS gateway with %s permissions',async (harness, mode)=>{
    const root=mkdtempSync(join(tmpdir(),'ax-cloud-egress-'));cleanup.push(()=>rmSync(root,{recursive:true,force:true}))
    execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',join(root,'key.pem'),'-out',join(root,'cert.pem'),'-days','1','-subj','/CN=localhost','-addext','subjectAltName=DNS:localhost,IP:127.0.0.1'],{stdio:'ignore'})
    const cert=readFileSync(join(root,'cert.pem')),key=readFileSync(join(root,'key.pem'))
    const approvals=new PersistentApprovalService()
    const app=new Hono().route('/api/internal/egress',createEgressRoutes(()=>approvals))
    const inFlight=new Set()
    const hub=serve({fetch:(...args)=>{
      const task=Promise.resolve(app.fetch(...args));inFlight.add(task)
      task.then(()=>inFlight.delete(task),()=>inFlight.delete(task));return task
    },hostname:'127.0.0.1',port:0})
    if(!hub.listening)await new Promise(resolve=>hub.once('listening',resolve))
    cleanup.push(async()=>{
      await new Promise(resolve=>{hub.close(resolve);hub.closeAllConnections()})
      await approvals.cancelAllPending('session')
      // Disconnected HTTP sockets can close before the durable approval poll
      // has observed cancellation. Drain handlers before closing the test DB.
      await Promise.allSettled([...inFlight])
    })
    let hits=0
    const destinationPort=await bind(http.createServer((_req,res)=>{hits++;res.end('fixture public data')}))
    const failures=[]
    const handlers=createEgressHandlers({control:hubEgressControl(new URL(`http://127.0.0.1:${hub.address().port}`)),intervalMs:20,onError:error=>failures.push(error.message),
      lookup:async(host)=>[{address:host==='hub.fixture.invalid'?'8.8.8.8':'1.1.1.1',family:4}],
      request:(_url,options,callback)=>{expect(options.hostname).toBe('1.1.1.1');return http.request({...options,hostname:'127.0.0.1',port:destinationPort},callback)},
    });cleanup.push(()=>handlers.close())
    const gateway=https.createServer({cert,key},(req,res)=>{
      if(req.url==='/.well-known/synbeat-egress'){res.end('{"egressProxyVersion":1}');return}
      void handlers.handleRequest(req,res)
    }).on('connect',handlers.handleConnect)
    const gatewayOrigin=`https://127.0.0.1:${await bind(gateway)}`
    vi.stubEnv('SYNBEAT_RUNTIME_EXECUTION_MODE','sandbox');vi.stubEnv('SYNBEAT_SANDBOX_PUBLIC_NETWORK','true')
    vi.stubEnv('SYNBEAT_MODEL_GATEWAY_URL',gatewayOrigin);vi.stubEnv('SYNBEAT_HUB_PUBLIC_URL','https://hub.fixture.invalid')
    getDatabase().insert(sessions).values({id:'session',organizationId:'org',agentId:'agent',workspaceId:'workspace'}).run()
    getDatabase().insert(runs).values({id:'run',organizationId:'org',sessionId:'session',workspaceId:'workspace',state:'running'}).run()
    const toolScope = harness === 'tools-only' ? { organizationId:'org', userId:'alice', agentId:'agent', sessionId:'session', runId:'run',
      nodeId:'cloud-sandbox', nodeEpoch:'epoch', consentId:'consent', workspaceRef:'workspace' } : undefined
    const now=new Date(),grant=issueRunGrant({version:1,organizationId:'org',workspaceId:'workspace',agentId:'agent',systemSessionId:'session',runId:'run',attempt:1,harness,
      permissionMode:'workspace-write',approvalPolicy:sandboxApprovalPolicy(mode),workspace:{access:'write',mountPath:'/workspace'},skills:[],
      ...(toolScope ? {toolExecution:{scope:toolScope}} : {}),
      network:{mode:toolScope?'restricted':'model-only',allowedDomains:['127.0.0.1'],egress:{proxyOrigin:gatewayOrigin}},secrets:[],
      limits:{cpu:1,memoryMb:512,diskMb:512,pids:64,timeoutSeconds:60},policyDecisionId:'policy',issuedAt:now.toISOString(),expiresAt:new Date(now.getTime()+60_000).toISOString()}, {})
    if (toolScope) {
      const raw = getRawDatabase()
      raw.prepare("INSERT INTO remote_tool_runs VALUES ('run','org',42,'agent','session','cloud-sandbox:workspace','epoch','consent','workspace',?,0,?,'epoch',?,'active',?,'')").run(JSON.stringify(toolScope), +now+60_000, +now+60_000, now.toISOString())
      raw.prepare("INSERT INTO cloud_tool_tasks(id,organization_id,user_id,agent_id,session_id,node_id,consent_id,workspace_ref,request_id,request_json,message,state,snapshot_json,created_at,error) VALUES ('run','org',42,'agent','session','cloud-sandbox:workspace','consent','workspace','intent','{}','request','running','{}',?,'')").run(now.toISOString())
      savePrivatePermissionMode('session','consent',mode)
    }
    const bridge=new ExecutorEgressBridge(gatewayOrigin,cert);cleanup.push(()=>bridge.close())
    const proxyUrl=await bridge.start();bridge.authorize(encodeRunGrantCapability(grant),grant.payload.expiresAt)
    let finished
    const command=curl('http://public.fixture.invalid/result').then(result=>(finished=result))
    if(mode!=='full'){
      await until(async()=>{if(failures.length)throw new Error(failures.join(';'));if(finished)throw new Error(finished.stderr);return(await approvals.getPendingRequests('session')).length===1})
      expect(hits).toBe(0)
      const request=(await approvals.getPendingRequests('session'))[0]
      expect(request.toolName).toBe('network_connection');await approvals.approve(request.id,'42')
    }
    const completed=await command
    expect(completed,JSON.stringify({failures,stderr:completed.stderr})).toMatchObject({code:0,stdout:'fixture public data'});expect(hits).toBe(1)
    if (toolScope && mode === 'request') {
      const rejected = curl('http://public.fixture.invalid/rejected')
      await until(async()=>(await approvals.getPendingRequests('session')).length===1)
      const request=(await approvals.getPendingRequests('session'))[0]
      await approvals.reject(request.id,'fixture denial','42')
      expect((await rejected).code).not.toBe(0)
      expect(hits).toBe(1)
    }
    if(mode!=='full'){
      const cancelled=curl('http://public.fixture.invalid/cancelled')
      await until(async()=>(await approvals.getPendingRequests('session')).length===1)
      const request=(await approvals.getPendingRequests('session'))[0]
      cancelled.cancel();await cancelled
      await until(async()=>(await approvals.getPendingRequests('session')).length===0)
      expect(hits).toBe(1)
      expect(getDatabase().select().from(approvalRequests).where(eq(approvalRequests.id,request.id)).get()).toMatchObject({status:'cancelled',decidedBy:null})
      await expect(approvals.approve(request.id,'42')).rejects.toMatchObject({statusCode:409})
    }
    if(mode==='request'){
      // Reproduce the operator's short curl deadline. The platform does not
      // change it or retry: the pending approval must be cancelled on timeout.
      const timedOut=curl('http://public.fixture.invalid/timeout',['--max-time','1'])
      await until(async()=>(await approvals.getPendingRequests('session')).length===1)
      const request=(await approvals.getPendingRequests('session'))[0]
      expect((await timedOut).code).toBe(28)
      await until(async()=>(await approvals.getPendingRequests('session')).length===0)
      expect(getDatabase().select().from(approvalRequests).where(eq(approvalRequests.id,request.id)).get()).toMatchObject({status:'cancelled',decidedBy:null})
      await expect(approvals.approve(request.id,'42')).rejects.toMatchObject({statusCode:409})
      expect(hits).toBe(1)
    }
    const decisions=getDatabase().select().from(approvalRequests).all()
    expect(decisions.filter(row=>row.status==='approved')).toEqual(mode==='full'?[]:[expect.objectContaining({decidedBy:'42'})])
    expect(decisions.some(row=>row.status==='rejected')).toBe(Boolean(toolScope && mode === 'request'))
    // Cancellation or grant revocation also blocks a direct gateway client
    // that retained the capability after its task was stopped.
    if (toolScope) getRawDatabase().prepare("UPDATE cloud_tool_tasks SET state='cancelling' WHERE id='run'").run()
    else getDatabase().update(runGrants).set({status:'revoked'}).where(eq(runGrants.runId,'run')).run()
    const stale=await curl('http://public.fixture.invalid/result',['--proxy',gatewayOrigin,'--proxy-cacert',join(root,'cert.pem'),'--proxy-header',`Proxy-Authorization: Bearer ${encodeRunGrantCapability(grant)}`])
    expect(stale.code).not.toBe(0);expect(hits).toBe(1)
    bridge.clear()
    expect((await curl('http://public.fixture.invalid/result',['--proxy',proxyUrl,'--noproxy',''])).code).not.toBe(0);expect(hits).toBe(1)
  })
})
