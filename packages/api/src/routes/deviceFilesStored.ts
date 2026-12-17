import {Hono,type Context} from 'hono'
import {bodyLimit} from 'hono/body-limit'
import {z} from 'zod'
import {HttpError,type AuthUserRow,type IdentityStore} from '@synbeat/core'
import {PostgresDeviceStore,type PostgresDatabase} from '@synbeat/core/postgres'
import {validDeviceFilePath,DEVICE_FILE_LIMIT,DEVICE_FILE_WORKSPACE_PREFIX,type DeviceFileMutation,type DeviceFileOperation} from '@synbeat/types'
import type {BlobBackend} from '../storage/blobStore.js'
import {PostgresDeviceFileService} from '../services/postgresDeviceFiles.js'
import {requireAuth} from './auth.js'
import {workspaceDownloadHeaders} from './workspaceFilesStored.js'

export function createStoredDeviceFileRoutes(identity:IdentityStore,database:PostgresDatabase,blobs:BlobBackend){
  const nodes=new Hono(),workspace=new Hono(),base='/hub/runtime/nodes/:nodeId/files'
  const scope=(c:Context)=>{const user=c.get('user') as AuthUserRow;return {userId:user.id,organizationId:(user as any).__membership.organizationId}}
  const service=(c:Context)=>new PostgresDeviceFileService(database,scope(c),blobs)
  const credential=(c:Context)=>({nodeId:c.req.param('nodeId')!,epoch:c.req.header('x-synbeat-node-epoch')??'',token:c.req.header('x-synbeat-node-token')??''})
  nodes.use(base+'/*',requireAuth(identity))
  nodes.use(base+'/*',bodyLimit({maxSize:29*1024*1024,onError:c=>c.json({detail:'文件请求过大。'},413)}))
  nodes.use(base+'/*',async(c,next)=>{c.header('Cache-Control','no-store');await next()})
  nodes.post(base+'/poll',async c=>{
    const parsed=z.object({version:z.literal(1),busy:z.array(z.string().uuid()).max(8)}).strict().safeParse(await c.req.json())
    if(!parsed.success)throw new HttpError(422,'文件轮询参数无效。')
    if(parsed.data.busy.length>=2)return c.json({items:await new PostgresDeviceStore(database,scope(c)).withDevice(credential(c),async()=>[])})
    return c.json({items:await service(c).store.claim(credential(c),2-parsed.data.busy.length)})
  })
  nodes.post(base+'/:requestId/input',async c=>c.json(await service(c).input(credential(c),c.req.param('requestId')!)))
  nodes.post(base+'/:requestId/result',async c=>c.json(await service(c).report(credential(c),c.req.param('requestId')!,await c.req.json())))
  workspace.use('/workspaces/:workspaceId/*',async(c,next)=>{
    const id=c.req.param('workspaceId')!
    if(!id.startsWith(DEVICE_FILE_WORKSPACE_PREFIX))return next()
    const response=await requireAuth(identity)(c,async()=>{
      const limited=await bodyLimit({maxSize:21*1024*1024,onError:c=>c.json({detail:'文件请求过大。'},413)})(c,async()=>{
      c.header('Cache-Control','no-store');c.header('X-Content-Type-Options','nosniff')
      const suffix=c.req.path.slice(c.req.path.lastIndexOf('/files')),method=c.req.method
      let operation:DeviceFileOperation,path=c.req.query('path')??'',mutation:DeviceFileMutation|undefined
      if(method==='GET'&&['/files/directory','/files/read','/files/download'].includes(suffix))operation=suffix.slice(7) as DeviceFileOperation
      else if(method==='POST'&&suffix==='/files'){
        operation='upload'
        const form=await c.req.formData(),file=form.get('file'),directory=form.get('path')??''
        if(!file||typeof file==='string'||!file.name||!validDeviceFilePath(file.name)||file.name.includes('/')||!validDeviceFilePath(directory)||form.getAll('file').length!==1)throw new HttpError(422,'上传文件名或路径无效。')
        if(file.size>DEVICE_FILE_LIMIT)throw new HttpError(413,'上传文件超过 20 MB。')
        path=(directory?directory+'/':'')+file.name;mutation={base64:Buffer.from(await file.arrayBuffer()).toString('base64')}
      }else if(method==='PUT'&&suffix==='/files/content'){
        operation='edit'
        const parsed=z.object({path:z.string(),content:z.string(),expected_content:z.string()}).strict().safeParse(await c.req.json())
        if(!parsed.success)throw new HttpError(422,'保存需要路径、内容和原始内容。')
        path=parsed.data.path;mutation={content:parsed.data.content,expectedContent:parsed.data.expected_content}
      }else throw new HttpError(403,'此文件操作暂不支持跨端访问。')
      const result=await service(c).request(id.slice(DEVICE_FILE_WORKSPACE_PREFIX.length),operation,path,c.req.raw.signal,mutation)
      if(result.kind==='download')c.res=new Response(new Uint8Array(Buffer.from(result.base64,'base64')),{headers:workspaceDownloadHeaders(result.filename)})
      else c.res=c.json({workspace_id:id,path,...result})
      })
      if(limited)c.res=limited
    })
    return response??c.res
  })
  return {nodes,workspace}
}
