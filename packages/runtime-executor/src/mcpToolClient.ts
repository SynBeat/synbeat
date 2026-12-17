import {Client,SSEClientTransport,StreamableHTTPClientTransport,type FetchLike} from '@modelcontextprotocol/client'
import {ProxyAgent,fetch as proxyFetch} from 'undici'
import {REMOTE_TOOL_MAX_OUTPUT_BYTES,type RunGrantMcp,type RemoteToolOperation} from '@synbeat/types'

export class McpOperationError extends Error {
  constructor(message:string,readonly dispatched:boolean){super(message)}
}
type McpOperation=Extract<RemoteToolOperation,{operation:'mcp'}>

/** One connection per operation. No credentials, discovery URLs or direct-fetch fallback. */
export async function executeMcpOperation(server:RunGrantMcp,operation:McpOperation,proxy:string,signal:AbortSignal):Promise<string>{
  const dispatcher=new ProxyAgent(proxy)
  try{return await runMcpProtocol(server,operation,async(input,init)=>
    await proxyFetch(input as string,{...init,dispatcher} as Parameters<typeof proxyFetch>[1]) as unknown as Response,signal)}
  finally{await dispatcher.destroy()}
}

/** The injectable transport is used by protocol fixtures; production supplies only the gateway proxy. */
export async function runMcpProtocol(server:RunGrantMcp,operation:McpOperation,fetcher:FetchLike,parentSignal:AbortSignal):Promise<string>{
  // Validate before connecting. Invalid input must never be reported as an
  // uncertain external action (or cause an unnecessary network connection).
  let args:Record<string,unknown>|undefined
  try{
    parentSignal.throwIfAborted()
    if(operation.action!=='tools'&&operation.action!=='call')throw new Error('Invalid MCP action.')
    if(operation.action==='call'){
      if(typeof operation.tool!=='string'||!operation.tool.trim())throw new Error('Missing MCP tool.')
      args=JSON.parse(operation.argumentsJson??'{}')
      if(!args||typeof args!=='object'||Array.isArray(args))throw new Error('MCP arguments must be an object.')
    }
  }catch{throw new McpOperationError('Invalid or cancelled MCP request; no tool call was dispatched.',false)}
  const abort=new AbortController(),signal=AbortSignal.any([parentSignal,abort.signal,AbortSignal.timeout(120000)])
  let dispatched=false,bytes=0,requests=0
  const endpoint=new URL(server.url)
  const fetch:FetchLike=async(input,init)=>{
    signal.throwIfAborted()
    const url=new URL(input)
    if(url.origin!==endpoint.origin||url.username||url.password||url.hash||++requests>32)throw new Error('MCP endpoint or request budget exceeded.')
    // This client never accepts redirects, even to another path on the same host.
    const response=await fetcher(input,{...init,redirect:'error',signal:AbortSignal.any([signal,...(init?.signal?[init.signal]:[])])})
    if(response.status>=300&&response.status<400)throw new Error('MCP redirects are not permitted.')
    if(!response.body)return response
    const reader=response.body.getReader()
    const body=new ReadableStream<Uint8Array>({
      async pull(controller){
        try{const result=await reader.read();if(result.done){controller.close();return}
          bytes+=result.value.byteLength
          if(bytes>REMOTE_TOOL_MAX_OUTPUT_BYTES){abort.abort();await reader.cancel();throw new Error('MCP response limit exceeded.')}
          controller.enqueue(result.value)
        }catch(error){controller.error(error)}
      },cancel:reason=>reader.cancel(reason),
    })
    return new Response(body,{status:response.status,statusText:response.statusText,headers:response.headers})
  }
  const client=new Client({name:'synbeat-sandbox',version:'1.0.0'},{capabilities:{},listMaxPages:4})
  const transport=server.transport==='sse'?new SSEClientTransport(endpoint,{fetch}):new StreamableHTTPClientTransport(endpoint,{fetch,
    reconnectionOptions:{maxRetries:0,initialReconnectionDelay:1000,maxReconnectionDelay:1000,reconnectionDelayGrowFactor:1}})
  // Close SSE immediately on an error, before EventSource can reconnect.
  const stop=()=>{void client.close().catch(()=>undefined)}
  signal.addEventListener('abort',stop,{once:true})
  client.onerror=()=>{abort.abort()}
  try{
    await client.connect(transport,{signal,timeout:120000})
    signal.throwIfAborted()
    let result:unknown
    if(operation.action==='tools')result=await client.request({method:'tools/list',params:operation.cursor?{cursor:operation.cursor}:{}},{signal,timeout:120000})
    else{
      // Mark before dispatch. Even a lost error response cannot prove an external action was rolled back.
      dispatched=true
      result=await client.callTool({name:operation.tool!,arguments:args},{signal,timeout:120000})
    }
    signal.throwIfAborted()
    const output=JSON.stringify(result)
    if(Buffer.byteLength(output)>REMOTE_TOOL_MAX_OUTPUT_BYTES)throw new Error('MCP output limit exceeded.')
    return output
  }catch{throw new McpOperationError(dispatched?'MCP call interrupted or failed; its external effects may be unknown. Do not automatically retry.':'MCP connection or discovery failed; no tool call was dispatched.',dispatched)}
  finally{signal.removeEventListener('abort',stop);abort.abort();await client.close().catch(()=>undefined)}
}
