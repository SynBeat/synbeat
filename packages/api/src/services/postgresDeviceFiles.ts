import {createHash,randomUUID} from 'node:crypto'
import {setTimeout as delay} from 'node:timers/promises'
import {HttpError} from '@synbeat/core'
import {PostgresDeviceFileStore,type DeviceCredential,type PostgresDatabase,type TenantScope} from '@synbeat/core/postgres'
import {DEVICE_FILE_LIMIT,type DeviceFileOperation,type DeviceFileMutation} from '@synbeat/types'
import type {BlobBackend} from '../storage/blobStore.js'
import {PostgresDeviceFilePayloads} from '../storage/postgresDeviceFilePayloads.js'
import {validateDeviceFileResult} from './deviceFileResult.js'
import {signalNodeWork} from './nodeWorkSignals.js'

export class PostgresDeviceFileService {
  readonly store:PostgresDeviceFileStore
  private readonly payloads:PostgresDeviceFilePayloads
  constructor(database:PostgresDatabase,scope:TenantScope,private readonly blobs:BlobBackend){this.store=new PostgresDeviceFileStore(database,scope);this.payloads=new PostgresDeviceFilePayloads(this.store,blobs)}
  async request(grantId:string,operation:DeviceFileOperation,path:string,signal?:AbortSignal,mutation?:DeviceFileMutation){
    if(!this.blobs.removeTransfer)throw new HttpError(503,'临时文件存储尚未就绪。')
    if(operation==='upload'){
      const base64=mutation&&'base64' in mutation?mutation.base64:undefined
      if(typeof base64!=='string'||base64.length>Math.ceil(DEVICE_FILE_LIMIT/3)*4||Buffer.from(base64,'base64').toString('base64')!==base64||Buffer.byteLength(base64,'base64')>DEVICE_FILE_LIMIT)throw new HttpError(413,'上传文件无效或超过 20 MB。')
    }else if(operation==='edit'){
      if(!mutation||!('content' in mutation)||typeof mutation.content!=='string'||typeof mutation.expectedContent!=='string')throw new HttpError(422,'保存需要原始内容。')
      if(Buffer.byteLength(mutation.content)>256*1024||Buffer.byteLength(mutation.expectedContent)>256*1024)throw new HttpError(413,'编辑文件过大。')
    }else if(mutation!==undefined)throw new HttpError(422,'文件操作无效。')
    signal?.throwIfAborted()
    const bytes=mutation?Buffer.from(JSON.stringify(mutation)):undefined
    const task=await this.store.enqueue({requestId:randomUUID(),grantId,operation,path,...(bytes?{inputDigest:createHash('sha256').update(bytes).digest('hex')}:{})},true)
    // The request is committed and someone is waiting on it. Wake its node now
    // instead of leaving the wait to the node's next poll.
    const node=await this.store.nodeOf(task.id).catch(()=>undefined)
    if(node)signalNodeWork(node)
    try{
      if(bytes)await this.payloads.put(task.id,'input',bytes)
      while(true){
        signal?.throwIfAborted()
        const current=await this.store.inspect(task.id)
        if(!current.accessible||current.state==='cancelled'||current.state==='unknown')throw new HttpError(409,'文件请求已失效；如已提交保存，请刷新文件核对结果后再操作。')
        if(current.state==='completed'){
          const result=validateDeviceFileResult({operation,path},JSON.parse((await this.payloads.get(task.id,'result')).toString('utf8')))
          if(result.kind==='error')throw new HttpError(result.status,result.detail)
          return result
        }
        await delay(250,undefined,{signal})
      }
    }finally{await this.store.cancel(task.id).catch(()=>undefined)}
  }
  async input(credential:DeviceCredential,id:string):Promise<DeviceFileMutation>{return JSON.parse((await this.payloads.get(id,'input',credential)).toString('utf8'))}
  async report(credential:DeviceCredential,id:string,value:unknown){
    const target=await this.store.describe(credential,id),result=validateDeviceFileResult(target,value)
    const payload=await this.payloads.put(id,'result',Buffer.from(JSON.stringify(result)),credential)
    await this.store.report(credential,id,payload.sha256)
    return {ok:true as const}
  }
}
