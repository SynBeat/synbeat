import { request } from 'node:http'
import { followupOperation, roomToolOperation } from '@synbeat/types'
import { nativeToolRequest } from './native-tool-client.js'

export async function requestFollowup(callId: string, input: unknown, signal?: AbortSignal): Promise<unknown> {
  const operation = followupOperation(input)
  return requestPlatformTool(callId, operation, signal)
}

export async function requestRoomTool(tool: string, callId: string, input: unknown, signal?: AbortSignal): Promise<unknown> {
  roomToolOperation(tool, input, callId)
  return requestPlatformTool(callId, input, signal, tool)
}

async function requestPlatformTool(callId: string, operation: unknown, signal?: AbortSignal, tool?: string): Promise<unknown> {
  signal?.throwIfAborted()
  const socketPath = process.env.SYNBEAT_FOLLOWUP_SOCKET, token = process.env.SYNBEAT_FOLLOWUP_TOKEN
  if (!socketPath || !token) {
    if (tool==='manage_schedule') return nativeToolRequest({operation:'schedule',callId,input:operation},signal)
    if (tool) throw new Error('No authorized room tool channel.')
    return nativeToolRequest({operation:'followup',callId,input:operation},signal)
  }
  return new Promise((resolve,reject)=>{
    const req = request({socketPath,path:'/',method:'POST',headers:{authorization:token,'content-type':'application/json'},signal},res=>{
      const chunks:Buffer[]=[];let size=0
      res.on('data',chunk=>{size+=chunk.length;if(size>128*1024)req.destroy(new Error('Follow-up response too large.'));else chunks.push(Buffer.from(chunk))})
      res.on('error',reject);res.on('end',()=>{try{const value=JSON.parse(Buffer.concat(chunks).toString());if(res.statusCode!==200)throw new Error(value.error||'Follow-up failed.');resolve(value)}catch(error){reject(error)}})
    })
    req.setTimeout(15000,()=>req.destroy(new Error('Follow-up tool timed out; list to inspect before retrying.')))
    req.on('error',reject);req.end(JSON.stringify({callId,input:operation,...(tool ? {tool} : {})}))
  })
}
