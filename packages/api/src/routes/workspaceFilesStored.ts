import {createHash} from 'node:crypto'
import {extname} from 'node:path'
import {Hono,type MiddlewareHandler} from 'hono'
import {bodyLimit} from 'hono/body-limit'
import {z} from 'zod'
import type {AuthUserRow,IdentityStore} from '@synbeat/core'
import type {PostgresDirectMessageStore,PostgresWorkspaceFileAccess,TenantScope,WorkspaceFileContext} from '@synbeat/core/postgres'
import {PostgresWorkspaceFiles,WorkspaceFilesError,workspaceRelativePath} from '../storage/postgresWorkspaceFiles.js'
import {userRootFiles} from './workspaceUserRootStored.js'
import {requireAuth} from './auth.js'
import {readDirectAttachment} from './directStored.js'
import type {BlobBackend} from '../storage/blobStore.js'

export interface StoredWorkspaceFilesOptions {
  files:PostgresWorkspaceFiles
  /** After human authorization, close this worker's idle tool environments.
   * Active or other-worker mounts remain protected by their SQL fences. */
  releaseIdle?:(organizationId:string,workspaceId:string)=>Promise<void>
}
const path=z.string().min(1).max(2048),content=z.string().max(256*1024)
const parse=<T>(schema:z.ZodType<T>,value:unknown)=>{const r=schema.safeParse(value);if(!r.success)throw new WorkspaceFilesError(422,'文件操作参数无效。');return r.data}
export function workspaceDownloadHeaders(filename:string) {
  const fallback=filename.normalize('NFKD').replace(/[^\x20-\x7e]|["\\]/g,'_')||'download'
  const encoded=encodeURIComponent(filename).replace(/['()*]/g,c=>'%'+c.charCodeAt(0).toString(16).toUpperCase())
  const mime:Record<string,string>={'.zip':'application/zip','.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.webp':'image/webp','.gif':'image/gif','.pdf':'application/pdf','.svg':'image/svg+xml','.txt':'text/plain; charset=utf-8','.md':'text/markdown; charset=utf-8'}
  return {'Content-Type':mime[extname(filename).toLowerCase()]??'application/octet-stream','Content-Disposition':`attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`,
    'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff','Content-Security-Policy':"sandbox; default-src 'none'"}
}
export function createStoredWorkspaceFilesRoutes(identity:IdentityStore,repository:(scope:TenantScope)=>PostgresWorkspaceFileAccess,options:StoredWorkspaceFilesOptions,
  direct:(scope:TenantScope)=>PostgresDirectMessageStore,blobs:BlobBackend) {
  const router=new Hono(),base='/workspaces/:workspaceId/files'
  // Nested virtual-root dispatch must reach the application's error mapper.
  router.onError(error=>{throw error})
  router.use('*',requireAuth(identity))
  router.use('*',bodyLimit({maxSize:21*1024*1024,onError:c=>{
    console.warn('[workspace-upload-rejected]',{method:c.req.method,path:c.req.path,reason:'payload_too_large',contentLength:c.req.header('content-length')??null})
    return c.json({detail:'上传文件不能超过 20 MiB。'},413)
  }}))
  router.use('*',async(c,next)=>{c.header('Cache-Control','private, no-store');await next()})
  const scope=(user:AuthUserRow):TenantScope=>({userId:user.id,organizationId:(user as any).__membership.organizationId})
  const fileErrors=async<T>(work:()=>Promise<T>)=> {
    try {return await work()}
    catch(error) {
      const code=(error as NodeJS.ErrnoException).code
      if(code==='ENOENT'||code==='ENOTDIR') throw new WorkspaceFilesError(404,'文件或目录不存在。')
      if(code==='EEXIST') throw new WorkspaceFilesError(409,'同名文件或目录已存在。')
      if(code==='EACCES'||code==='EPERM'||code==='ELOOP') throw new WorkspaceFilesError(403,'工作区文件暂不可访问。')
      throw error
    }
  }
  const access=async<T>(c:any,mode:'read'|'write',work:(context:WorkspaceFileContext)=>T)=> {
    const userScope=scope(c.get('user')),repo=repository(userScope),workspace=c.req.param('workspaceId'),session=c.req.query('session_id')
    // Revalidate under locks after idle cleanup and before filesystem access.
    const inspected=await repo.inspect(workspace,mode==='write',session)
    c.req.raw.signal.throwIfAborted()
    await options.releaseIdle?.(userScope.organizationId,inspected.workspaceId)
    const authorizedWork=(ctx:WorkspaceFileContext)=>{c.req.raw.signal.throwIfAborted();return work(ctx)}
    return fileErrors(()=>mode==='read'?repo.browse(workspace,authorizedWork,session):repo.use(workspace,mode,authorizedWork,session))
  }
  router.get('/rooms/:roomId/file-spaces',async c=>c.json({items:await repository(scope(c.get('user')))
    .roomFileSpaces(c.req.param('roomId'),c.req.query('workspace_id'))}))
  router.post('/rooms/:roomId/files/share',async c=>{
    const body=parse(z.object({workspace_id:z.string().min(1).max(200),agent_id:z.string().min(1).max(200),path}).strict(),await c.req.json())
    const repo=repository(scope(c.get('user'))),room=c.req.param('roomId')
    const source=await repo.authorizeRoomFileShare(room,body.workspace_id,body.agent_id)
    workspaceRelativePath(body.path)
    if(body.path.split('/').some(part=>part.startsWith('.')))throw new WorkspaceFilesError(403,'不能共享隐藏文件。')
    c.req.raw.signal.throwIfAborted()
    await options.releaseIdle?.(source.organizationId,source.workspaceId)
    return c.json(await fileErrors(()=>repo.shareRoomFile(room,body.workspace_id,body.agent_id,(working,shared)=>{
      c.req.raw.signal.throwIfAborted()
      return options.files.shareRoomFile(working,shared,body.path)
    })))
  })
  const virtualRoot=userRootFiles(router,repository,scope,userScope=>direct(userScope).fileSpaces())
  router.use('/workspaces/user-root/files/*',virtualRoot)
  router.use('/workspaces/user-root/files',virtualRoot)
  const directFiles:MiddlewareHandler=async(c,next)=>{
    const workspace=c.req.param('workspaceId')
    if(!workspace?.startsWith('direct:'))return next()
    const peer=workspace.slice('direct:'.length),repo=direct(scope(c.get('user')))
    if(c.req.query('session_id')!==undefined)throw new WorkspaceFilesError(404,'私聊空间不存在。')
    const operation=c.req.path.split('/files').at(-1),selected=c.req.query('path')??''
    if(!['GET','HEAD'].includes(c.req.method)){
      await repo.authorize(peer)
      throw new WorkspaceFilesError(403,'请在私聊中发送附件。')
    }
    if(operation==='/directory'||operation==='/tree'){
      if(selected)throw new WorkspaceFilesError(404,'私聊附件没有子目录。')
      const rows=await repo.files(peer)
      if(rows.length>5000)throw new WorkspaceFilesError(413,'附件数量超出限制，请从聊天消息打开附件。')
      const files=rows.map(row=>({path:Buffer.from(row.id).toString('base64url')+'/'+row.index+(extname(row.name).match(/^\.[a-z0-9]{1,16}$/i)?.[0]??''),
        name:row.name,size:row.size,mtime:Math.floor(row.created_at.getTime()/1000),is_dir:false,protected:true}))
      return c.json(operation==='/directory'?{workspace_id:workspace,path:'',entries:files}:{workspace_id:workspace,files})
    }
    const key=/^([A-Za-z0-9_-]{1,1024})\/([0-9])(?:\.[a-z0-9]{1,16})?$/i.exec(selected)
    if(!key||!['/read','/download'].includes(operation??''))throw new WorkspaceFilesError(404,'私聊附件不存在。')
    const {file,bytes}=await readDirectAttachment(repo,blobs,Buffer.from(key[1],'base64url').toString('utf8'),Number(key[2]),peer)
    if(operation==='/read'){
      if(bytes.length>256*1024)throw new WorkspaceFilesError(413,'附件太大，请下载查看。')
      return c.json({workspace_id:workspace,path:selected,size:bytes.length,content:bytes.toString('utf8')})
    }
    return new Response(new Uint8Array(bytes),{headers:{...workspaceDownloadHeaders(file.name),'Content-Length':String(bytes.length)}})
  }
  router.use(base+'/*',directFiles)
  router.use(base,directFiles)
  router.get(base+'/directory',async c=>c.json(await access(c,'read',ctx=>({workspace_id:ctx.workspaceId,path:c.req.query('path')??'',entries:options.files.list(ctx,c.req.query('path')??'')}))))
  router.get(base+'/tree',async c=>c.json(await access(c,'read',ctx=>({workspace_id:ctx.workspaceId,files:options.files.tree(ctx,'',c.req.query('include_all')==='true').filter(e=>!e.is_dir)}))))
  router.get(base+'/read',async c=>c.json(await access(c,'read',ctx=> {
    const selected=c.req.query('path')??'',bytes=options.files.read(ctx,selected)
    return {workspace_id:ctx.workspaceId,path:selected,size:bytes.byteLength,content:bytes.toString('utf8')}
  })))
  router.get(base+'/download',async c=> {
    const file=await access(c,'read',ctx=>options.files.download(ctx,c.req.query('path')??''))
    const etag='"'+createHash('sha256').update(file.bytes).digest('hex')+'"',headers={...workspaceDownloadHeaders(file.filename),ETag:etag}
    if(c.req.header('If-None-Match')===etag) return new Response(null,{status:304,headers})
    return new Response(new Uint8Array(file.bytes),{headers:{...headers,'Content-Length':String(file.bytes.byteLength)}})
  })
  router.post(base+'/directory',async c=> {
    const body=parse(z.object({path}).strict(),await c.req.json())
    return c.json(await access(c,'write',ctx=>{options.files.mkdir(ctx,body.path);return {workspace_id:ctx.workspaceId,path:body.path}}),201)
  })
  router.post(base+'/new',async c=> {
    const body=parse(z.object({path,content}).strict(),await c.req.json())
    return c.json(await access(c,'write',ctx=>({workspace_id:ctx.workspaceId,...options.files.create(ctx,body.path,body.content)})),201)
  })
  router.put(base+'/content',async c=> {
    const body=parse(z.object({path,content,expected_content:content}).strict(),await c.req.json())
    return c.json(await access(c,'write',ctx=>({workspace_id:ctx.workspaceId,...options.files.update(ctx,body.path,body.content,body.expected_content)})))
  })
  router.post(base,async c=> {
    const repo=repository(scope(c.get('user')))
    await repo.inspect(c.req.param('workspaceId'),true,c.req.query('session_id'))
    const form=await c.req.formData(),file=form.get('file'),directory=form.get('path')??''
    if(!(file instanceof File)||typeof directory!=='string'||[...form.keys()].some(k=>!['file','path'].includes(k))||form.getAll('file').length!==1||form.getAll('path').length>1) throw new WorkspaceFilesError(422,'请上传一个文件并指定相对目录。')
    workspaceRelativePath(file.name);workspaceRelativePath(directory,true)
    if(file.name.includes('/')) throw new WorkspaceFilesError(422,'文件名不能包含目录。')
    if(file.size>20*1024*1024) throw new WorkspaceFilesError(413,'上传文件不能超过 20 MiB。')
    const bytes=new Uint8Array(await file.arrayBuffer()),selected=directory?directory+'/'+file.name:file.name
    return c.json(await access(c,'write',ctx=>({workspace_id:ctx.workspaceId,...options.files.upload(ctx,selected,bytes),mtime:Math.floor(Date.now()/1000)})),201)
  })
  router.patch(base,async c=> {
    const body=parse(z.object({from_path:path,to_path:path}).strict(),await c.req.json())
    return c.json(await access(c,'write',ctx=>({workspace_id:ctx.workspaceId,...options.files.move(ctx,body.from_path,body.to_path)})))
  })
  router.delete(base,async c=>c.json(await access(c,'write',ctx=>({workspace_id:ctx.workspaceId,...options.files.remove(ctx,c.req.query('path')??'')}))))
  return router
}
