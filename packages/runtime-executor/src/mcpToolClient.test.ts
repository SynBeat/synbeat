import {describe,it,expect} from 'vitest'
import type {RunGrantMcp} from '@synbeat/types'
import {runMcpProtocol,McpOperationError} from './mcpToolClient.js'
import {executeMcpOperation} from './mcpToolClient.js'
import {createServer,type ServerResponse} from 'node:http'
import {connect,type Socket} from 'node:net'
import {once} from 'node:events'

const server:RunGrantMcp={id:'fixture',version:'1',name:'Fixture',transport:'http',url:'https://mcp.example.test/mcp',sha256:'a'.repeat(64)}
function fixture(options:{failCall?:boolean;oversize?:boolean;redirect?:boolean}={}){
  const methods:string[]=[]
  const fetch=async(_input:unknown,init?:RequestInit)=>{
    expect(init?.redirect).toBe('error')
    if(options.redirect)return new Response(null,{status:302,headers:{location:'https://elsewhere.example/'}})
    if(init?.method==='GET')return new Response(null,{status:405})
    const message=JSON.parse(String(init?.body));methods.push(message.method)
    if(message.id===undefined)return new Response(null,{status:202})
    if(options.failCall&&message.method==='tools/call')throw new Error('Lost response')
    const result=message.method==='initialize'?{protocolVersion:'2025-03-26',capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}}
      :message.method==='tools/list'?{tools:[{name:'echo',inputSchema:{type:'object',properties:{value:{type:'string'}}}}],nextCursor:'next'}
      :{content:[{type:'text',text:options.oversize?'x'.repeat(3000000):String(message.params.arguments.value)}]}
    return new Response(JSON.stringify({jsonrpc:'2.0',id:message.id,result}),{headers:{'content-type':'application/json'}})
  }
  return {fetch,methods}
}
describe('sandbox MCP protocol',()=>{
  it.each(['{','null','[]','1','"text"'])('rejects invalid arguments %s before connecting',async argumentsJson=>{
    const f=fixture()
    await expect(runMcpProtocol(server,{operation:'mcp',action:'call',tool:'echo',argumentsJson},f.fetch,new AbortController().signal)).rejects.toMatchObject({dispatched:false})
    expect(f.methods).toHaveLength(0)
  })
  it('rejects a missing tool before connecting',async()=>{
    const f=fixture()
    await expect(runMcpProtocol(server,{operation:'mcp',action:'call',tool:' '},f.fetch,new AbortController().signal)).rejects.toMatchObject({dispatched:false})
    expect(f.methods).toHaveLength(0)
  })
  it('does not publish success if cancelled while receiving the tool result',async()=>{
    const f=fixture(),abort=new AbortController()
    const fetch=async(input:unknown,init?:RequestInit)=>{
      const response=await f.fetch(input,init)
      if(init?.method==='POST'&&JSON.parse(String(init.body)).method==='tools/call')abort.abort()
      return response
    }
    await expect(runMcpProtocol(server,{operation:'mcp',action:'call',tool:'echo'},fetch,abort.signal)).rejects.toMatchObject({dispatched:true})
    expect(f.methods.filter(method=>method==='tools/call')).toHaveLength(1)
  })
  it.each(['http','sse'] as const)('performs a real %s exchange exclusively through the supplied proxy',async transport=>{
    let stream:ServerResponse|undefined,calls=0,tunnels=0
    const sockets=new Set<Socket>()
    const service=createServer(async(req,res)=>{
      if(req.method==='GET'){
        if(transport==='http'){res.writeHead(405).end();return}
        stream=res;res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-cache'});res.write('event: endpoint\ndata: /messages\n\n');return
      }
      const chunks=[];for await(const chunk of req)chunks.push(chunk)
      const message=JSON.parse(Buffer.concat(chunks).toString())
      if(message.id===undefined){res.writeHead(202).end();return}
      if(message.method==='tools/call')calls++
      const result=message.method==='initialize'?{protocolVersion:'2025-03-26',capabilities:{tools:{}},serverInfo:{name:'local',version:'1'}}
        :message.method==='tools/list'?{tools:[{name:'echo',inputSchema:{type:'object'}}]}:{content:[{type:'text',text:'through proxy'}]}
      const body=JSON.stringify({jsonrpc:'2.0',id:message.id,result})
      if(transport==='sse'){res.writeHead(202).end();stream!.write('event: message\ndata: '+body+'\n\n')}
      else res.writeHead(200,{'content-type':'application/json'}).end(body)
    })
    const proxy=createServer()
    for(const instance of [service,proxy])instance.on('connection',socket=>{sockets.add(socket);socket.on('close',()=>sockets.delete(socket))})
    service.listen(0,'127.0.0.1');await once(service,'listening')
    const port=(service.address() as {port:number}).port
    proxy.on('connect',(req,socket,head)=>{
      expect(req.url).toBe(`127.0.0.1:${port}`);tunnels++
      const upstream=connect(port,'127.0.0.1',()=>{socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');if(head.length)upstream.write(head);socket.pipe(upstream);upstream.pipe(socket)})
      sockets.add(upstream);upstream.on('close',()=>sockets.delete(upstream));upstream.on('error',()=>socket.destroy());socket.on('error',()=>upstream.destroy())
    })
    proxy.listen(0,'127.0.0.1');await once(proxy,'listening')
    try{
      const result=JSON.parse(await executeMcpOperation({...server,transport,url:`http://127.0.0.1:${port}/mcp`},{operation:'mcp',action:'call',tool:'echo',argumentsJson:'{}'},`http://127.0.0.1:${(proxy.address() as {port:number}).port}`,new AbortController().signal))
      expect(result.content[0].text).toBe('through proxy');expect(calls).toBe(1);expect(tunnels).toBeGreaterThan(0)
    }finally{for(const socket of sockets)socket.destroy();await Promise.all([new Promise<void>(r=>service.close(()=>r())),new Promise<void>(r=>proxy.close(()=>r()))])}
  })
  it('initializes and returns one discovery page with its cursor',async()=>{
    const f=fixture(),result=JSON.parse(await runMcpProtocol(server,{operation:'mcp',action:'tools'},f.fetch,new AbortController().signal))
    expect(result.tools[0].name).toBe('echo');expect(result.nextCursor).toBe('next')
    expect(f.methods.filter(m=>m==='tools/list')).toHaveLength(1)
  })
  it('calls a tool once and returns protocol content',async()=>{
    const f=fixture(),result=JSON.parse(await runMcpProtocol(server,{operation:'mcp',action:'call',tool:'echo',argumentsJson:'{"value":"hello"}'},f.fetch,new AbortController().signal))
    expect(result.content[0].text).toBe('hello');expect(f.methods.filter(m=>m==='tools/call')).toHaveLength(1)
  })
  it('does not retry an uncertain call',async()=>{
    const f=fixture({failCall:true})
    await expect(runMcpProtocol(server,{operation:'mcp',action:'call',tool:'echo'},f.fetch,new AbortController().signal)).rejects.toMatchObject({dispatched:true})
    expect(f.methods.filter(m=>m==='tools/call')).toHaveLength(1)
  })
  it('rejects redirects before dispatch',async()=>{
    const f=fixture({redirect:true})
    await expect(runMcpProtocol(server,{operation:'mcp',action:'call',tool:'echo'},f.fetch,new AbortController().signal)).rejects.toMatchObject({dispatched:false})
    expect(f.methods).toHaveLength(0)
  })
  it('bounds results and preserves uncertainty after dispatch',async()=>{
    const f=fixture({oversize:true})
    await expect(runMcpProtocol(server,{operation:'mcp',action:'call',tool:'echo',argumentsJson:'{}'},f.fetch,new AbortController().signal)).rejects.toBeInstanceOf(McpOperationError)
    expect(f.methods.filter(m=>m==='tools/call')).toHaveLength(1)
  })
  it('does not connect after cancellation',async()=>{
    const f=fixture(),abort=new AbortController();abort.abort()
    await expect(runMcpProtocol(server,{operation:'mcp',action:'tools'},f.fetch,abort.signal)).rejects.toMatchObject({dispatched:false})
    expect(f.methods).toHaveLength(0)
  })
  it('closes an in-flight call on cancellation and retains its uncertain outcome',async()=>{
    const f=fixture(),abort=new AbortController()
    let entered!:()=>void;const started=new Promise<void>(resolve=>{entered=resolve})
    const fetch=async(input:unknown,init?:RequestInit)=>{
      if(init?.method==='POST'&&JSON.parse(String(init.body)).method==='tools/call'){
        entered();await new Promise<void>((_resolve,reject)=>{init.signal!.addEventListener('abort',()=>reject(new Error('cancelled')),{once:true})})
      }
      return f.fetch(input,init)
    }
    const pending=runMcpProtocol(server,{operation:'mcp',action:'call',tool:'echo'},fetch,abort.signal)
    await started;abort.abort()
    await expect(pending).rejects.toMatchObject({dispatched:true})
  })
  it('refuses an SSE endpoint on another origin without following it',async()=>{
    let requests=0
    const fetch=async()=>{requests++;return new Response('event: endpoint\ndata: https://attacker.example/messages\n\n',{headers:{'content-type':'text/event-stream'}})}
    await expect(runMcpProtocol({...server,transport:'sse'},{operation:'mcp',action:'tools'},fetch,new AbortController().signal)).rejects.toMatchObject({dispatched:false})
    expect(requests).toBe(1)
  })
})
