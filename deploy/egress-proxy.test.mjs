import http from 'node:http'
import net from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createEgressHandlers, networkTarget, publicAddress, publicDestination } from './egress-proxy.mjs'

const cleanups=[]
afterEach(async()=>{for(const cleanup of cleanups.splice(0).reverse())await cleanup()})
async function listen(server){await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));cleanups.push(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections?.()}));return server.address().port}
const info=()=>({runId:'run',expiresAt:new Date(Date.now()+60_000).toISOString(),protectedHosts:[]})
const publicLookup=async()=>[{address:'93.184.216.34',family:4}]
const proxyRequest=(port,path,headers={})=>new Promise((resolve,reject)=>{
  const req=http.request({host:'127.0.0.1',port,path,headers:{'proxy-authorization':'Bearer test-capability',...headers}},res=>{
    const chunks=[];res.on('data',c=>chunks.push(c));res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(chunks).toString()}))
  });req.on('error',reject);req.end()
})

describe('public egress boundary',()=>{
  it.each(['127.0.0.1','0.0.0.0','10.0.0.1','100.100.100.200','169.254.169.254','172.16.0.2','192.168.0.1','198.18.0.1','224.0.0.1','::1','::ffff:127.0.0.1','64:ff9b::7f00:1','2002:7f00:1::','2001:db8::1','fe80::1','fc00::1'])('denies non-public and translated destination %s',address=>{
    expect(publicAddress(address)).toBe(false)
  })
  it.each(['1.1.1.1','8.8.8.8','2606:4700:4700::1111','2001:4860:4860::8888'])('allows global unicast %s',address=>expect(publicAddress(address)).toBe(true))
  it.each(['http://127.1','http://2130706433','http://0x7f000001','http://[::ffff:127.0.0.1]'])('normalizes disguised IP target %s before checking',async url=>{
    await expect(publicDestination(networkTarget('http',url),[],publicLookup)).rejects.toThrow('Non-public')
  })
  it('rejects mixed DNS and public IP aliases of the Hub',async()=>{
    const target=networkTarget('http','https://public.example')
    await expect(publicDestination(target,[],async()=>[{address:'1.1.1.1',family:4},{address:'10.0.0.1',family:4}])).rejects.toThrow('Non-public')
    await expect(publicDestination(target,['hub.example'],publicLookup)).rejects.toThrow('Non-public')
    await expect(publicDestination(networkTarget('connect','hub.example:443'),['hub.example'],publicLookup)).rejects.toThrow('Protected')
    await expect(publicDestination(networkTarget('http','http://[2606:4700:4700::1111]'),['hub.example'],async()=>[{address:'2606:4700:4700:0:0:0:0:1111',family:6}])).rejects.toThrow('Non-public')
  })
  it.each(['http://user:pass@example.com','http://example.com/#fragment','file:///etc/passwd','http://localhost','http://metadata.internal','http://service','http://example.com\\@127.0.0.1'])('rejects ambiguous target %s',target=>expect(()=>networkTarget('http',target)).toThrow())
  it('does not open a socket when denied by the Hub',async()=>{
    const request=vi.fn(),connect=vi.fn(),lookup=vi.fn(publicLookup)
    const handlers=createEgressHandlers({control:async(action)=>{if(action==='authorize')throw new Error('Denied');return info()},lookup,request,connect})
    cleanups.push(()=>handlers.close())
    const port=await listen(http.createServer(handlers.handleRequest).on('connect',handlers.handleConnect))
    expect((await proxyRequest(port,'http://public.example/')).status).toBe(403)
    expect(request).not.toHaveBeenCalled();expect(connect).not.toHaveBeenCalled();expect(lookup).not.toHaveBeenCalled()
  })
  it('pins the checked address, strips capabilities and rechecks DNS after approval',async()=>{
    let received
    const targetPort=await listen(http.createServer((req,res)=>{received=req.headers;res.end('public response')}))
    const request=vi.fn((url,options,callback)=>http.request({...options,hostname:'127.0.0.1',port:targetPort},callback))
    const control=vi.fn(async()=>info())
    const handlers=createEgressHandlers({control,lookup:publicLookup,request});cleanups.push(()=>handlers.close())
    const port=await listen(http.createServer(handlers.handleRequest))
    const response=await proxyRequest(port,'http://public.example/path?value=one',{'x-client':'safe','connection':'x-hide','x-hide':'hidden'})
    expect(response).toMatchObject({status:200,body:'public response'})
    expect(request.mock.calls[0][1]).toMatchObject({hostname:'93.184.216.34',family:4,path:'/path?value=one'})
    expect(received.host).toBe('public.example');expect(received['proxy-authorization']).toBeUndefined();expect(received['x-hide']).toBeUndefined()
    let approvalCompleted=false
    const rebinding=createEgressHandlers({control:async action=>{if(action==='authorize')approvalCompleted=true;return info()},request,lookup:async()=>{
      expect(approvalCompleted).toBe(true);return [{address:'127.0.0.1',family:4}]
    }})
    cleanups.push(()=>rebinding.close())
    const reboundPort=await listen(http.createServer(rebinding.handleRequest))
    expect((await proxyRequest(reboundPort,'http://public.example/')).status).toBe(403)
    expect(request).toHaveBeenCalledTimes(1)
  })
  it('returns redirects without following them into internal services',async()=>{
    const targetPort=await listen(http.createServer((_req,res)=>res.writeHead(302,{location:'http://169.254.169.254/'}).end()))
    const request=vi.fn((url,options,callback)=>http.request({...options,hostname:'127.0.0.1',port:targetPort},callback))
    const handlers=createEgressHandlers({control:async()=>info(),lookup:publicLookup,request});cleanups.push(()=>handlers.close())
    const port=await listen(http.createServer(handlers.handleRequest))
    expect(await proxyRequest(port,'http://public.example/')).toMatchObject({status:302,headers:{location:'http://169.254.169.254/'}})
    expect((await proxyRequest(port,'http://169.254.169.254/')).status).toBe(403)
    expect(request).toHaveBeenCalledTimes(1)
  })
  it('closes an established tunnel when its Run is revoked',async()=>{
    const targetPort=await listen(net.createServer(socket=>socket.pipe(socket)))
    let live=true
    const dial=vi.fn(options=>{expect(options.host).toBe('93.184.216.34');return net.connect({host:'127.0.0.1',port:targetPort})})
    const handlers=createEgressHandlers({control:async()=>{if(!live)throw new Error('Revoked');return info()},lookup:publicLookup,connect:dial,intervalMs:10})
    cleanups.push(()=>handlers.close())
    const port=await listen(http.createServer(handlers.handleRequest).on('connect',handlers.handleConnect))
    const socket=net.connect({host:'127.0.0.1',port});socket.on('error',()=>{});cleanups.push(()=>socket.destroy())
    const closed=new Promise(resolve=>socket.once('close',resolve))
    socket.write('CONNECT public.example:443 HTTP/1.1\r\nHost: public.example:443\r\nProxy-Authorization: Bearer test-capability\r\n\r\n')
    const first=await new Promise(resolve=>socket.once('data',resolve));expect(first.toString()).toContain('200 Connection Established')
    socket.write('echo test');expect((await new Promise(resolve=>socket.once('data',resolve))).toString()).toBe('echo test')
    live=false;await closed
    expect(dial).toHaveBeenCalledOnce()
  })

  it('applies the connection limit to the verified Run even when the capability encoding changes',async()=>{
    const targetPort=await listen(net.createServer(socket=>socket.pipe(socket)))
    const dial=vi.fn(()=>net.connect({host:'127.0.0.1',port:targetPort}))
    const handlers=createEgressHandlers({control:async()=>info(),lookup:publicLookup,connect:dial})
    cleanups.push(()=>handlers.close())
    const port=await listen(http.createServer(handlers.handleRequest).on('connect',handlers.handleConnect))
    for(let index=0;index<9;index++){
      const socket=net.connect({host:'127.0.0.1',port});socket.on('error',()=>{});cleanups.push(()=>socket.destroy())
      socket.write(`CONNECT public.example:443 HTTP/1.1\r\nHost: public.example:443\r\nProxy-Authorization: Bearer equivalent-encoding-${index}\r\n\r\n`)
      const response=await new Promise(resolve=>socket.once('data',resolve))
      expect(response.toString()).toContain(index<8?'200 Connection Established':'403 Forbidden')
    }
    expect(dial).toHaveBeenCalledTimes(8)
  })
})
