import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, writeFileSync, fsyncSync } from 'node:fs'
import { dirname, join, extname, basename } from 'node:path'
import { getDatabase, getRawDatabase, HttpError, type AuthUserRow } from '@synbeat/core'
import type { NodeRunEnvelope } from '@synbeat/types'
import { requireRoomPermission, requireWorkspacePermission } from '../middleware/auth.js'
import type { ExecutionNode, NodeDelivery } from './executionNodeService.js'
import { roomSharedDir } from '../workspacePaths.js'
import { WorkspaceRunLeaseService } from './workspaceRunLeaseService.js'
import { releaseIdleSandboxWriters } from './sandboxProviderFactory.js'
import { appendRoomEvent } from './roomEventService.js'
import { wsHub } from '../ws/hub.js'

const hash=(value:Uint8Array)=>createHash('sha256').update(value).digest('hex')
export async function publishNodeArtifacts(user:AuthUserRow,node:ExecutionNode,runId:string,files:Array<{path:string;sha256:string;size:number;data:string}>){
  if(user.id!==node.user_id)throw new HttpError(403,'只有执行设备的拥有者可以发布这些成果。')
  const raw=getRawDatabase(),run=raw.prepare('SELECT * FROM desktop_execution_runs WHERE run_id=? AND node_id=? AND organization_id=?').get(runId,node.id,node.organization_id) as NodeDelivery|undefined
  if(!run||run.state!=='completed')throw new HttpError(409,'只能发布已完成执行的成果。')
  const envelope=JSON.parse(run.payload_json) as NodeRunEnvelope,g=envelope.grant.payload
  requireRoomPermission(user,run.room_id);requireWorkspacePermission(user,g.workspaceId,'write')
  return shareAgentFiles(user,{organizationId:g.organizationId,workspaceId:g.workspaceId,agentId:g.agentId,roomId:run.room_id,workerId:node.id,runId},files)
}

export type ShareFile = {path:string;sha256:string;size:number;data:string}
export async function shareAgentFiles(user:AuthUserRow,context:{organizationId:string;workspaceId:string;agentId:string;roomId:string;workerId?:string;runId?:string;authorize?:()=>void},files:ShareFile[]){
  const {runId}=context,g=context,raw=getRawDatabase()
  if(!Array.isArray(files)||!files.length||files.length>20)throw new HttpError(422,'请选择共享文件。')
  let total=0;const seen=new Set<string>()
  const checked=files.map(file=>{
    if(typeof file.path!=='string'||file.path.length>1024||/[\u0000-\u001f\u007f]/.test(file.path)||file.path.includes('\\')||file.path.split('/').some(part=>!part||part==='.'||part==='..'||part.startsWith('.'))||(runId&&!/^[-a-zA-Z0-9]{1,80}$/.test(runId)))throw new HttpError(422,'文件路径无效。')
    const key=file.path.normalize('NFC').toLowerCase();if(seen.has(key))throw new HttpError(422,'文件路径重复。');seen.add(key)
    if(typeof file.data!=='string'||file.data.length>14*1024*1024||!/^[A-Za-z0-9+/]*={0,2}$/.test(file.data))throw new HttpError(422,'文件数据无效。')
    const bytes=Buffer.from(file.data,'base64')
    if(bytes.length>10*1024*1024||(total+=bytes.length)>20*1024*1024||bytes.length!==file.size||hash(bytes)!==file.sha256)throw new HttpError(422,'文件大小或内容校验失败。')
    return {...file,bytes,sourcePath:file.path}
  })
  await releaseIdleSandboxWriters(g.organizationId,g.workspaceId)
  const leases=new WorkspaceRunLeaseService(),leaseId=`file-share:${randomUUID()}`
  leases.acquire({organizationId:g.organizationId,workspaceId:g.workspaceId,runId:leaseId,workerId:context.workerId||String(user.id),leaseType:'write',expiresAt:new Date(Date.now()+30_000).toISOString()})
  try{
    context.authorize?.()
    const root=roomSharedDir(g.workspaceId),published:Array<{path:string;sha256:string;size:number}>=[]
    let folder=(raw.prepare('SELECT folder FROM desktop_shared_agent_folders WHERE workspace_id=? AND agent_id=?').get(g.workspaceId,g.agentId) as {folder:string}|undefined)?.folder
    if(!folder){
      const agent=raw.prepare('SELECT name FROM agents WHERE organization_id=? AND id=?').get(g.organizationId,g.agentId) as {name:string}|undefined
      const name=(agent?.name||'智能体').normalize('NFC').replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g,'-').replace(/^\.+|[. ]+$/g,'').trim().slice(0,80)||'智能体'
      folder=name
      for(let n=2;;n++){
        const occupied=raw.prepare('SELECT 1 FROM desktop_shared_agent_folders WHERE workspace_id=? AND folder=? COLLATE NOCASE').get(g.workspaceId,folder)
        if(existsSync(join(root,folder))&&lstatSync(join(root,folder)).isSymbolicLink())throw new HttpError(409,'共享目录已变化。')
        if(!occupied&&!existsSync(join(root,folder)))break
        folder=`${name} (${n})`
      }
      raw.prepare('INSERT INTO desktop_shared_agent_folders VALUES (?,?,?)').run(g.workspaceId,g.agentId,folder)
    }
    const outputs:Array<{path:string;sha256:string;size:number}>=[],links:Array<{sourcePath:string;path:string}>=[]
    for(const source of checked){
      const prior=runId?raw.prepare('SELECT p.path,a.sha256 FROM desktop_execution_publications p JOIN desktop_execution_artifacts a ON a.run_id=p.run_id AND a.path=p.path WHERE p.run_id=? AND p.source_path=?').get(runId,source.sourcePath) as {path:string;sha256:string}|undefined:undefined
      if(prior&&prior.sha256!==source.sha256)throw new HttpError(409,'已发布成果不可覆盖，请提交新版本。')
      const file={...source,path:prior?.path||`${folder}/${source.sourcePath}`}

      let parent=root
      for(const part of dirname(file.path).split('/')){
        parent=join(parent,part);if(!existsSync(parent))mkdirSync(parent,{mode:0o700})
        const stat=lstatSync(parent);if(stat.isSymbolicLink()||!stat.isDirectory())throw new HttpError(409,'共享目录已变化。')
      }
      // Across turns preserve earlier files with a short numbered filename,
      // rather than creating a directory for each execution or overwriting work.
      if(!prior){
        const original=file.path,ext=extname(original),stem=basename(original,ext)
        for(let n=2;existsSync(join(root,file.path));n++){
          const fd=openSync(join(root,file.path),constants.O_RDONLY|constants.O_NOFOLLOW)
          let same=false
          try{const stat=fstatSync(fd);if(!stat.isFile()||stat.nlink!==1)throw new HttpError(409,'共享文件已变化。');same=stat.size===file.size&&hash(readFileSync(fd))===file.sha256}finally{closeSync(fd)}
          if(same)break
          file.path=join(dirname(original),`${stem} (${n})${ext}`).replace(/\\/g,'/')
        }
      }
      const target=join(root,file.path)
      const old=runId?raw.prepare('SELECT sha256 FROM desktop_execution_artifacts WHERE run_id=? AND path=?').get(runId,file.path) as {sha256:string}|undefined:undefined
      if(old&&old.sha256!==file.sha256)throw new HttpError(409,'已发布成果不可覆盖，请提交新版本。')
      const created=!existsSync(target)
      if(!created){
        const fd=openSync(target,constants.O_RDONLY|constants.O_NOFOLLOW)
        try{const stat=fstatSync(fd);if(!stat.isFile()||stat.nlink!==1||stat.size!==file.size||hash(readFileSync(fd))!==file.sha256)throw new HttpError(409,'已发布文件内容已变化。')}finally{closeSync(fd)}
      }else{
        const fd=openSync(target,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600)
        try{writeFileSync(fd,file.bytes);fsyncSync(fd)}finally{closeSync(fd)}
      }
      if(runId?!old:created)published.push({path:file.path,sha256:file.sha256,size:file.size})
      links.push({sourcePath:file.sourcePath,path:file.path})
      outputs.push({path:file.path,sha256:file.sha256,size:file.size})
    }
    getDatabase().transaction(tx=>{
      if(runId)for(const link of links)raw.prepare('INSERT OR IGNORE INTO desktop_execution_publications VALUES (?,?,?)').run(runId,link.sourcePath,link.path)
      if(runId)for(const file of published)raw.prepare('INSERT INTO desktop_execution_artifacts (run_id,path,sha256,size) VALUES (?,?,?,?)').run(runId,file.path,file.sha256,file.size)
      if(published.length)appendRoomEvent(tx,g.organizationId,context.roomId,user.username,`${user.username} ${runId?'发布':'共享'}了 ${published.length} 个文件：${published.map(file=>file.path.split('/').pop()).join('、')}`,{event:runId?'node_artifacts_published':'room_files_shared',...(runId?{run_id:runId}:{}),agent_id:g.agentId,files:published,workspace_id:g.workspaceId})
    })
    if(published.length)await wsHub.broadcastGlobal(g.organizationId,{type:'team.room.message',room_id:context.roomId})
    return {items:outputs.map(file=>({run_id:runId,path:`shared/${file.path}`,sha256:file.sha256,size:file.size})),published:published.length}
  }finally{leases.releaseForRun(g.organizationId,leaseId)}
}
