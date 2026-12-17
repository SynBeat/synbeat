import type {Hono,MiddlewareHandler} from 'hono'
import type {AuthUserRow} from '@synbeat/core'
import type {PostgresWorkspaceFileAccess,TenantScope} from '@synbeat/core/postgres'
import {WorkspaceFilesError,workspaceRelativePath} from '../storage/postgresWorkspaceFiles.js'

// A reserved virtual name, independent of mutable/display names. No symlinks,
// client-provided mount maps or filesystem paths are used to join workspaces.
const prefix='~workspace-'
const folder=(id:string)=>prefix+Buffer.from(id).toString('hex')
export function userRootFiles(router:Hono,repository:(scope:TenantScope)=>PostgresWorkspaceFileAccess,
  scope:(user:AuthUserRow)=>TenantScope,listDirectSpaces:(scope:TenantScope)=>Promise<{public_id:string;username:string}[]>):MiddlewareHandler {
  return async c=>{
    const repo=repository(scope(c.get('user')))
    const root=await repo.inspect('user-root',false,c.req.query('session_id'))
    const url=new URL(c.req.url),operation=url.pathname.split('/files')[1]??'',method=c.req.method
    let body:any,form:FormData|undefined
    if(method==='POST'&&!operation)form=await c.req.raw.clone().formData()
    else if(['POST','PUT','PATCH'].includes(method))body=await c.req.raw.clone().json()
    const selected=method==='PATCH'?body?.from_path:body?.path??form?.get('path')??url.searchParams.get('path')??''
    workspaceRelativePath(selected,true)
    const resolve=(path:string)=>{
      workspaceRelativePath(path,true)
      const [first,...rest]=path.split('/')
      if(!first.startsWith(prefix))return {workspace:root.workspaceId,path,prefix:''}
      const hex=first.slice(prefix.length),id=Buffer.from(hex,'hex').toString('utf8')
      if(!hex||folder(id)!==first||id==='user-root'||id===root.workspaceId)throw new WorkspaceFilesError(404,'工作区不存在或无权访问。')
      return {workspace:id,path:rest.join('/'),prefix:first+'/'}
    }
    const target=resolve(selected)
    if(target.prefix&&!target.path&&!['GET','HEAD'].includes(method)&&!(method==='POST'&&!operation))throw new WorkspaceFilesError(409,'系统管理的文件夹不能直接修改、移动或删除。')
    if(method==='PATCH'){
      const destination=resolve(body?.to_path)
      if(destination.workspace!==target.workspace||destination.prefix&&!destination.path)throw new WorkspaceFilesError(409,'不能跨工作区移动文件，请先下载再上传。')
      body.to_path=destination.path;body.from_path=target.path
    }else if(body)body.path=target.path
    if(form){
      if(form.getAll('path').length>1)throw new WorkspaceFilesError(422,'上传目录参数不能重复。')
      form.set('path',target.path)
    }
    url.pathname=url.pathname.replace('/workspaces/user-root/files','/workspaces/'+encodeURIComponent(target.workspace)+'/files')
    url.pathname=url.pathname.slice(url.pathname.indexOf('/workspaces/'))
    if(url.searchParams.has('path'))url.searchParams.set('path',target.path)
    const headers=new Headers(c.req.raw.headers)
    headers.delete('content-length')
    if(form)headers.delete('content-type')
    // Re-enter the ordinary route: authorization, session checks, idle cleanup,
    // SQL fences, upload limits and filesystem checks remain in one place.
    const response=await router.fetch(new Request(url,{method,headers,signal:c.req.raw.signal,
      ...(['GET','HEAD'].includes(method)?{}:{body:form??JSON.stringify(body)})}))
    if(!response.ok||!response.headers.get('content-type')?.includes('application/json'))return response
    const result=await response.json() as any
    const qualify=(value:string)=>target.prefix+value
    result.workspace_id='user-root'
    for(const key of ['path','from_path','deleted'])if(typeof result[key]==='string')result[key]=qualify(result[key])
    for(const key of ['entries','files'])if(Array.isArray(result[key]))result[key]=result[key].map((e:any)=>({...e,path:qualify(e.path)}))
    if(!selected&&method==='GET'&&(operation==='/directory'||operation==='/tree')){
      const [workspaces,direct]=await Promise.all([repo.listUserWorkspaces(),listDirectSpaces(scope(c.get('user')))])
      workspaces.push(...direct.map(peer=>({id:'direct:'+peer.public_id,name:peer.username,updated_at:0,space_kind:'colleague'})))
      if(workspaces.length>5000)throw new WorkspaceFilesError(413,'工作区数量超出限制，请从具体工作区访问文件。')
      if(operation==='/directory'){
        result.entries.push(...workspaces.map(w=>({path:folder(w.id),name:w.name,is_dir:true,size:0,
          mtime:Math.floor(new Date(w.updated_at).getTime()/1000),protected:true,workspace_id:w.id,space_kind:w.space_kind})))
        if(result.entries.length>5000)throw new WorkspaceFilesError(413,'文件条目超出限制，请从具体工作区访问文件。')
      }else for(const workspace of workspaces){
        const child=new URL(url);child.pathname=child.pathname.replace('/workspaces/'+encodeURIComponent(target.workspace)+'/files','/workspaces/'+encodeURIComponent(workspace.id)+'/files')
        const res=await router.fetch(new Request(child,{headers,signal:c.req.raw.signal}))
        if(!res.ok)return res
        const tree=await res.json() as any
        result.files.push(...tree.files.map((e:any)=>({...e,path:folder(workspace.id)+'/'+e.path})))
        if(result.files.length>5000)throw new WorkspaceFilesError(413,'文件条目超出限制，请从具体工作区访问文件。')
      }
    }
    return new Response(JSON.stringify(result),{status:response.status,headers:response.headers})
  }
}
