import http from 'node:http'
import https from 'node:https'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { ExecutorEgressBridge } from './egressBridge.js'
import { executeMcpOperation } from './mcpToolClient.js'

let root: string, cert: Buffer, key: Buffer
const cleanup: Array<() => unknown | Promise<unknown>> = []
beforeAll(()=>{
  root=mkdtempSync(join(tmpdir(),'ax-egress-tls-'))
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',join(root,'key.pem'),'-out',join(root,'cert.pem'),'-days','1','-subj','/CN=localhost','-addext','subjectAltName=DNS:localhost,IP:127.0.0.1'],{stdio:'ignore'})
  cert=readFileSync(join(root,'cert.pem'));key=readFileSync(join(root,'key.pem'))
})
afterEach(async()=>{await Promise.all(cleanup.splice(0).reverse().map(fn=>fn()))})
afterAll(()=>rmSync(root,{recursive:true,force:true}))
const request=(url: string,path='http://public.example/file')=>new Promise<{status:number;body:string}>((resolve,reject)=>{
  const proxy=new URL(url)
  const req=http.request({hostname:proxy.hostname,port:proxy.port,path,headers:{host:new URL(path).host,'proxy-authorization':'Bearer client-forgery'}},res=>{
    const chunks:Buffer[]=[];res.on('data',c=>chunks.push(c));res.on('end',()=>resolve({status:res.statusCode!,body:Buffer.concat(chunks).toString()}))
  });req.on('error',reject);req.end()
})
async function gateway(version = 1,connectStatus=200) {
  const tokens:string[]=[]
  const sockets=new Set<import('node:stream').Duplex>()
  const server=https.createServer({cert,key},(req,res)=>{if(req.url==='/.well-known/synbeat-egress'){res.end(JSON.stringify({egressProxyVersion:version}));return}tokens.push(String(req.headers['proxy-authorization']));res.end('from public proxy')})
  server.on('connect',(req,socket,head)=>{
    tokens.push(String(req.headers['proxy-authorization']));sockets.add(socket);socket.on('close',()=>sockets.delete(socket));socket.on('error',()=>{})
    if(connectStatus!==200){socket.end(`HTTP/1.1 ${connectStatus} Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);return}
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');if(head.length)socket.write(head);socket.on('data',bytes=>socket.write(bytes))
  })
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve))
  const address=server.address();if(!address || typeof address==='string')throw new Error('listen failed')
  cleanup.push(()=>new Promise<void>(resolve=>{for(const socket of sockets)socket.destroy();server.close(()=>resolve());server.closeAllConnections()}))
  return {origin:`https://127.0.0.1:${address.port}`,tokens}
}
describe('executor egress bridge',()=>{
  it.each(['http','sse'] as const)('returns a gateway denial promptly to the real %s MCP proxy client without reconnecting',async transport=>{
    const remote=await gateway(1,403),bridge=new ExecutorEgressBridge(remote.origin,cert)
    cleanup.push(()=>bridge.close())
    const proxy=await bridge.start(false);bridge.authorize('denied-run',new Date(Date.now()+60_000).toISOString())
    const signal=AbortSignal.timeout(3000)
    await expect(executeMcpOperation({id:'blocked',version:'1',name:'Blocked',transport,url:'http://blocked.example.test/mcp',sha256:'a'.repeat(64)},
      {operation:'mcp',action:'tools'},proxy,signal)).rejects.toMatchObject({dispatched:false})
    expect(signal.aborted).toBe(false)
    expect(remote.tokens).toEqual(['Bearer denied-run'])
  })
  it('fails before exposing a proxy when the gateway has not been upgraded or enabled',async()=>{
    const remote=await gateway(0),bridge=new ExecutorEgressBridge(remote.origin,cert)
    cleanup.push(()=>bridge.close())
    await expect(bridge.start()).rejects.toThrow('Upgrade and enable the gateway')
    expect(remote.tokens).toEqual([])
  })
  it('requires a trusted TLS gateway and rotates per-Run capability without changing the Harness proxy URL',async()=>{
    const remote=await gateway(), bridge=new ExecutorEgressBridge(remote.origin,cert)
    cleanup.push(()=>bridge.close())
    const previous=process.env.HTTPS_PROXY
    const url=await bridge.start()
    expect(process.env.HTTPS_PROXY).toBe(url)
    expect(await request(url)).toMatchObject({status:403})
    bridge.authorize('first-run',new Date(Date.now()+60_000).toISOString())
    expect(await request(url)).toMatchObject({status:200,body:'from public proxy'})
    bridge.clear();expect((await request(url)).status).toBe(403)
    bridge.authorize('second-run',new Date(Date.now()+60_000).toISOString())
    expect((await request(url)).status).toBe(200)
    expect(remote.tokens).toEqual(['Bearer first-run','Bearer second-run'])
    await bridge.close();expect(process.env.HTTPS_PROXY).toBe(previous)
  })
  it('cuts an established CONNECT tunnel as soon as local Run authority is cleared',async()=>{
    const remote=await gateway(),bridge=new ExecutorEgressBridge(remote.origin,cert)
    cleanup.push(()=>bridge.close())
    const url=new URL(await bridge.start());bridge.authorize('tunnel-run',new Date(Date.now()+60_000).toISOString())
    const connect=http.request({hostname:url.hostname,port:url.port,method:'CONNECT',path:'public.example:443'})
    const connected=once(connect,'connect');connect.end()
    const [response,socket]=await connected as [http.IncomingMessage,import('node:stream').Duplex,Buffer]
    socket.on('error',()=>{});expect(response.statusCode).toBe(200)
    bridge.refresh('renewed-run',new Date(Date.now()+120_000).toISOString())
    const echo=once(socket,'data');socket.write('message');expect((await echo)[0].toString()).toBe('message')
    expect((await request(url.href)).status).toBe(200)
    const closed=once(socket,'close');bridge.clear();await closed
    expect(remote.tokens).toEqual(['Bearer tunnel-run','Bearer renewed-run'])
  })
  it('never disables TLS verification and refuses expired authority',async()=>{
    const remote=await gateway(),bridge=new ExecutorEgressBridge(remote.origin)
    cleanup.push(()=>bridge.close())
    await expect(bridge.start()).rejects.toThrow()
    const trusted=new ExecutorEgressBridge(remote.origin,cert);cleanup.push(()=>trusted.close())
    await trusted.start()
    expect(()=>trusted.authorize('expired',new Date(Date.now()-1).toISOString())).toThrow('expired')
    expect(remote.tokens).toEqual([])
  })
})
