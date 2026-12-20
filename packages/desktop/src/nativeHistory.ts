import { spawn } from 'node:child_process'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import type { NativeHistoryEntry, NativeHistoryMessage, NativeHistoryResponse } from '@synbeat/types'
import { ClaudeInstallation } from './claudeNative.js'
import { CodexNativeInstallation } from './codexNativeInstallation.js'
import { CodexSetupClient } from './codexProbe.js'

export const nativeHistoryId=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export type DiscoveredProject={folder:string;updatedAt:number;directoryOnly?:boolean}
const claudeBucket=(folder:string)=>folder.replace(/[^a-zA-Z0-9]/g,'-')
type Snapshot={entry:NativeHistoryEntry;messages:NativeHistoryMessage[]}
const sameFolder=(path:unknown,workspace:string)=>typeof path==='string'&&isAbsolute(path)&&
  resolve(path.replace(/^\\\\\?\\/,''))===resolve(workspace)
const title=(value:string)=>value.replace(/\s+/g,' ').trim().slice(0,150)
function textParts(input:unknown):string {
  if(typeof input==='string')return input
  return Array.isArray(input)?input.flatMap(part=>part?.type==='text'&&typeof part.text==='string'?[part.text]:[]).join('\n'):''
}
function append(messages:NativeHistoryMessage[],role:'user'|'assistant',text:string,at?:number) {
  if(!text.trim())return
  messages.push({role,...(at&&Number.isFinite(at)?{at}:{}),text:text.length>6000?text.slice(0,6000)+'…':text})
  if(messages.length>40)messages.shift()
}

// Do not index a user's entire home. Only examine the project bucket of the selected grant.
// Claude replaces punctuation in its bucket names, so verify the original cwd inside each file too.
export async function claudeHistory(workspace:string,signal:AbortSignal,id?:string,
  root=process.env.CLAUDE_CONFIG_DIR||join(homedir(),'.claude')):Promise<NativeHistoryResponse>{
  if(!isAbsolute(root)||!isAbsolute(workspace)||id&&!nativeHistoryId.test(id))throw Error('Invalid project.')
  const dir=join(root,'projects',claudeBucket(workspace))
  const real=await realpath(dir).catch((e:NodeJS.ErrnoException)=>{if(e.code!=='ENOENT')throw e})
  if(!real||!sameFolder(real,dir))return {items:[],emptyReason:'no-transcripts'}
  const names=id?[id]:(await readdir(dir,{withFileTypes:true})).flatMap(entry=>
    entry.isFile()&&entry.name.endsWith('.jsonl')&&nativeHistoryId.test(entry.name.slice(0,-6))?[entry.name.slice(0,-6)]:[])
  if(!names.length)return {items:[],emptyReason:'no-transcripts'}
  const files:{id:string;mtime:number}[]=[]
  for(let i=0;i<names.length;i+=24){
    signal.throwIfAborted()
    await Promise.all(names.slice(i,i+24).map(async name=>{
      const stat=await lstat(join(dir,name+'.jsonl')).catch(()=>undefined)
      if(stat?.isFile()&&stat.nlink===1)files.push({id:name,mtime:stat.mtimeMs})
    }))
  }
  const read=async (name:string):Promise<Snapshot|undefined>=>{
    const path=join(dir,name+'.jsonl')
    const file=await open(path,'r')
    try{
      const stat=await file.stat({bigint:true}),actual=await lstat(path,{bigint:true})
      if(!stat.isFile()||stat.nlink!==1n||!actual.isFile()||stat.ino!==actual.ino||stat.dev!==actual.dev||!sameFolder(await realpath(path),path))return
      const size=Number(stat.size)
      const part=async(start:number,length:number)=>{
        const block=Buffer.alloc(length)
        const {bytesRead}=await file.read(block,0,length,start)
        return block.toString('utf8',0,bytesRead).split('\n').slice(start?1:0)
      }
      const limit=id?2*1024*1024:96*1024
      const lines=await part(0,Math.min(size,limit))
      if(id&&size>limit)lines.push(...await part(Math.max(limit-1,size-limit),Math.min(limit,size-limit+1)))
      let matched=false,first='',label=''
      const messages:NativeHistoryMessage[]=[]
      for(const line of lines){
        if(!line)continue
        let row
        try{row=JSON.parse(line)}catch{continue}
        if(!row||row.isSidechain||row.isMeta)continue
        if(row.type==='custom-title'&&typeof row.customTitle==='string')label=title(row.customTitle)
        if(row.type!=='user'&&row.type!=='assistant')continue
        if(row.sessionId!==name||!sameFolder(row.cwd,workspace))return
        matched=true
        const content=textParts(row.message?.content)
        if(row.type==='user'&&!first)first=title(content)
        if(id)append(messages,row.type,content,Date.parse(row.timestamp))
      }
      if(!matched)return
      return {entry:{id:name,title:label||first||name,updatedAt:Number(stat.mtimeMs),busy:null},messages}
    }finally{await file.close()}
  }
  const items:NativeHistoryEntry[]=[]
  const recent=files.sort((a,b)=>b.mtime-a.mtime).slice(0,100)
  for(let i=0;i<recent.length;i+=6){
    signal.throwIfAborted()
    for(const result of await Promise.all(recent.slice(i,i+6).map(f=>read(f.id).catch(()=>undefined)))){
      if(!result)continue
      if(id)return {items:[result.entry],messages:result.messages}
      items.push(result.entry)
    }
  }
  return {items}
}

export function codexSnapshot(thread:any,workspace:string):Snapshot|undefined{
  if(!thread||typeof thread.id!=='string'||!nativeHistoryId.test(thread.id)||!sameFolder(thread.cwd,workspace)||
    thread.ephemeral||thread.source?.subAgent||thread.status?.type==='systemError')return
  let busy=thread.status?.type==='active'
  const messages:NativeHistoryMessage[]=[]
  for(const turn of Array.isArray(thread.turns)?thread.turns:[]){
    if(turn.status==='inProgress')busy=true
    const at=typeof turn.startedAt==='number'?turn.startedAt*1000:undefined
    for(const item of Array.isArray(turn.items)?turn.items:[]){
      if(item.type==='userMessage')append(messages,'user',textParts(item.content),at)
      if(item.type==='agentMessage')append(messages,'assistant',textParts(item.text),at)
    }
  }
  return {entry:{id:thread.id,title:title(String(thread.name||thread.preview||thread.id)),
    updatedAt:Number(thread.updatedAt||0)*1000,busy},messages}
}

// Windows app-server paths may use the extended drive form. Keep UNC and device paths out.
export function codexProject(thread:unknown):DiscoveredProject|undefined{
  const cwd=(thread as {cwd?:unknown}|null)?.cwd
  if(typeof cwd!=='string'||!isAbsolute(cwd))return
  const folder=process.platform==='win32'?cwd.replace(/^\\\\\?\\(?=[a-zA-Z]:\\)/,''):cwd
  if(process.platform==='win32'&&!/^[a-zA-Z]:[\\/]/.test(folder))return
  const snapshot=codexSnapshot(thread,folder)
  if(snapshot)return {updatedAt:snapshot.entry.updatedAt,folder}
}

// The input index can outlive the conversation transcript. Only use it for
// folder discovery. Never treat an index entry as proof of a resumable session.
async function claudeIndex(root:string,signal:AbortSignal,indexed:Set<string>){
  const file=join(root,'history.jsonl')
  const rows=new Map<string,number>()
  const before=await lstat(file,{bigint:true}).catch(()=>undefined)
  if(!before?.isFile()||before.nlink!==1n||!sameFolder(await realpath(file).catch(()=>''),file))return rows
  const handle=await open(file,'r').catch(()=>undefined)
  if(!handle)return rows
  try{
    const stat=await handle.stat({bigint:true})
    if(!stat.isFile()||stat.nlink!==1n||stat.ino!==before.ino||stat.dev!==before.dev)return rows
    const size=Number(stat.size),offset=Math.max(0,size-4*1024*1024)
    const buffer=Buffer.alloc(size-offset)
    const {bytesRead}=await handle.read(buffer,0,buffer.length,offset)
    for(const line of buffer.toString('utf8',0,bytesRead).split('\n').slice(offset?1:0).reverse()){
      signal.throwIfAborted()
      if(!line||line.length>256*1024)continue
      let row
      try{row=JSON.parse(line)}catch{continue}
      const {project,sessionId,timestamp}=row??{}
      if(typeof project!=='string'||!isAbsolute(project)||typeof sessionId!=='string'||!nativeHistoryId.test(sessionId)||
        !Number.isSafeInteger(timestamp)||timestamp<=0)continue
      if(rows.size>=100&&!rows.has(project))continue
      indexed.add(sessionId)
      if(!rows.has(project))rows.set(project,timestamp)
    }
  }finally{await handle.close()}
  return rows
}

// The input index knows paths, even when Claude has already removed the transcripts.
// For indexed sessions only inspect directory entries. For headless sessions that never
// appeared in the index, recover the original cwd from a small, verified header.
async function unindexedClaudeFolder(path:string,id:string,bucket:string,signal:AbortSignal){
  const handle=await open(path,'r').catch(()=>undefined)
  if(!handle)return
  try{
    const stat=await handle.stat({bigint:true}),actual=await lstat(path,{bigint:true})
    if(!stat.isFile()||stat.nlink!==1n||!actual.isFile()||actual.ino!==stat.ino||actual.dev!==stat.dev||!sameFolder(await realpath(path),path))return
    const limit=Math.min(Number(stat.size),96*1024)
    const decoder=new TextDecoder()
    let prefix=''
    for(let offset=0;offset<limit;){
      signal.throwIfAborted()
      const buf=Buffer.alloc(Math.min(8192,limit-offset))
      const {bytesRead}=await handle.read(buf,0,buf.length,offset)
      if(!bytesRead)break
      offset+=bytesRead
      const lines=(prefix+decoder.decode(buf.subarray(0,bytesRead),{stream:offset<limit})).split('\n')
      prefix=offset<limit?lines.pop()!:''
      for(const line of lines){
        let row
        try{row=JSON.parse(line)}catch{continue}
        if(!row||row.isSidechain||row.isMeta||row.type!=='user')continue
        if(row.sessionId!==id||typeof row.cwd!=='string'||!isAbsolute(row.cwd)||claudeBucket(row.cwd)!==bucket)return
        return {folder:row.cwd,updatedAt:Number(stat.mtimeMs)}
      }
    }
  }catch{signal.throwIfAborted()}finally{await handle.close()}
}

export async function claudeProjects(signal:AbortSignal,root=process.env.CLAUDE_CONFIG_DIR||join(homedir(),'.claude')){
  if(!isAbsolute(root))return []
  signal.throwIfAborted()
  const base=join(root,'projects')
  const indexed=new Set<string>()
  const [projects,buckets]=await Promise.all([claudeIndex(root,signal,indexed),realpath(base).then(real=>
    sameFolder(real,base)?readdir(base,{withFileTypes:true}):[]).catch(()=>[])])
  const key=(name:string)=>process.platform==='win32'?name.toLowerCase():name
  const populated=new Set<string>()
  type Header={path:string;id:string;bucket:string}
  const first:Header[]=[],remaining:Header[]=[]
  const dirs=buckets.filter(d=>d.isDirectory())
  for(let i=0;i<dirs.length;i+=8){
    signal.throwIfAborted()
    await Promise.all(dirs.slice(i,i+8).map(async d=>{
      const dir=join(base,d.name),bucket=key(d.name)
      if(!sameFolder(await realpath(dir).catch(()=>''),dir))return
      const names=await readdir(dir,{withFileTypes:true}).catch(()=>[])
      let sampled=false
      for(const file of names){
        const id=file.name.slice(0,-6)
        if(!file.isFile()||!file.name.endsWith('.jsonl')||!nativeHistoryId.test(id))continue
        populated.add(bucket)
        // Different working directories can map to the same bucket (a.b and a-b).
        // Skip only known session IDs, never a whole bucket based on one index hit.
        if(indexed.has(id))continue
        const queue=sampled?remaining:first
        if(queue.length>=150)break
        queue.push({path:join(dir,file.name),id,bucket:d.name})
        sampled=true
      }
    }))
  }
  // Give each unindexed project a chance before spending the budget on a large one.
  const unindexed=first.concat(remaining).slice(0,150)
  for(let i=0;i<unindexed.length;i+=6){
    signal.throwIfAborted()
    const rows=await Promise.all(unindexed.slice(i,i+6).map(f=>unindexedClaudeFolder(f.path,f.id,f.bucket,signal)))
    for(const row of rows)if(row)projects.set(row.folder,Math.max(projects.get(row.folder)??0,row.updatedAt))
  }
  signal.throwIfAborted()
  return [...projects].map(([folder,updatedAt])=>({folder,updatedAt,
    ...(!populated.has(key(claudeBucket(folder)))?{directoryOnly:true}:{})}))
    .sort((a,b)=>Number(!!a.directoryOnly)-Number(!!b.directoryOnly)||b.updatedAt-a.updatedAt)
}

type CodexConnection=Pick<CodexSetupClient,'request'|'initialized'|'close'|'reusable'>
type NativeInstallation=Pick<Awaited<ReturnType<CodexNativeInstallation['inspect']>>,'executable'>
type QueryWorker={installation:NativeInstallation;controller:AbortController;client:CodexConnection;timer?:ReturnType<typeof setTimeout>}

// One idle, read-only app-server per signed-in desktop profile. Never reuse a
// task worker or cached messages. Every operation still verifies the installation.
export class NativeHistoryReader {
  private readonly codex=new CodexNativeInstallation()
  private readonly claude=new ClaudeInstallation()
  private idle?:QueryWorker
  private closed=false
  constructor(private readonly connect=(file:string,signal:AbortSignal):CodexConnection=>{
    const child=spawn(file,['app-server','--listen','stdio://'],{cwd:this.codex.cwd,env:this.codex.env,windowsHide:true,stdio:['pipe','pipe','pipe']})
    return new CodexSetupClient(child,signal,{},24*1024*1024)
  }){}
  private release(worker:QueryWorker){
    clearTimeout(worker.timer)
    if(this.idle===worker)this.idle=undefined
    void worker.client.close().catch(()=>undefined)
  }
  close(){
    this.closed=true
    if(this.idle)this.release(this.idle)
  }
  private async query(installation:NativeInstallation,signal:AbortSignal,read:(client:CodexConnection)=>Promise<NativeHistoryResponse>){
    signal.throwIfAborted()
    if(this.closed)throw Error('History reader closed')
    // inspect() returns the same object only for an unchanged, valid identity.
    const idle=this.idle
    this.idle=undefined
    if(idle)clearTimeout(idle.timer)
    const reuse=idle&&idle.installation===installation&&idle.client.reusable
    if(idle&&!reuse)this.release(idle)
    const controller=reuse?idle.controller:new AbortController()
    const worker:QueryWorker=reuse?idle:{installation,controller,client:this.connect(installation.executable,controller.signal)}
    const abort=()=>controller.abort(signal.reason)
    signal.addEventListener('abort',abort,{once:true})
    let ok=false
    try{
      if(!reuse){
        await worker.client.request('initialize',{clientInfo:{name:'synbeat_local_history',version:'0.1.3'},capabilities:{experimentalApi:true}})
        worker.client.initialized()
      }
      const result=await read(worker.client)
      signal.throwIfAborted()
      ok=true
      return result
    }finally{
      signal.removeEventListener('abort',abort)
      if(ok&&!this.closed&&!this.idle&&worker.client.reusable){
        this.idle=worker
        worker.timer=setTimeout(()=>this.release(worker),20_000)
        worker.timer.unref()
      }else this.release(worker)
    }
  }
  async inspect(kind:'codex'|'claude-code',signal:AbortSignal){
    return (kind==='codex'?this.codex:this.claude).inspect(signal)
  }
  async discover(kind:'codex'|'claude-code',signal:AbortSignal){
    const native=await this.inspect(kind,signal)
    const rows:DiscoveredProject[]=[]
    if(kind==='claude-code')rows.push(...await claudeProjects(signal))
    else await this.codexHistory(native,'',signal,undefined,false,rows)
    signal.throwIfAborted()
    return {rows,credentialGeneration:native.credentialGeneration}
  }
  async read(kind:'codex'|'claude-code',workspace:string,signal:AbortSignal,id?:string,
    {preview=true,checkActivity=true}:{preview?:boolean;checkActivity?:boolean}={}){
    const native=await this.inspect(kind,signal)
    let snapshot:NativeHistoryResponse
    if(kind==='claude-code'){
      const [history,activity]=await Promise.all([claudeHistory(workspace,signal,id),
        id&&checkActivity?this.claude.activity(native.executable,workspace,signal):undefined])
      if(activity)for(const entry of history.items)entry.busy=activity(entry.id)
      snapshot=history
    }else snapshot=await this.codexHistory(native,workspace,signal,id,preview)
    signal.throwIfAborted()
    return {snapshot,credentialGeneration:native.credentialGeneration}
  }
  private async codexHistory(native:NativeInstallation,workspace:string,signal:AbortSignal,id?:string,preview=true,discovered?:DiscoveredProject[]):Promise<NativeHistoryResponse>{
    return this.query(native,signal,async client=>{
      if(id){
        const result=await client.request('thread/read',{threadId:id,includeTurns:false}) as {thread:Record<string,unknown>}
        const found=codexSnapshot(result.thread,workspace)
        if(!found||found.entry.id!==id)throw Error('Session unavailable.')
        if(!preview)return {items:[found.entry]}
        // Prefer bounded recent turns over loading large tool logs for the entire conversation.
        const page=await client.request('thread/turns/list',{threadId:id,limit:20,sortDirection:'desc',itemsView:'full'})
          .catch(()=>undefined) as {data?:unknown[]}|undefined
        const thread=Array.isArray(page?.data)?{...result.thread,turns:page.data.reverse()}:
          (await client.request('thread/read',{threadId:id,includeTurns:true}) as {thread:unknown}).thread
        const recent=codexSnapshot(thread,workspace)
        if(!recent||recent.entry.id!==id)throw Error('Session unavailable.')
        return {items:[recent.entry],messages:recent.messages}
      }
      const filters={...(discovered?{}:{cwd:workspace}),limit:100,archived:false,sourceKinds:['cli','vscode','appServer','exec']}
      // Avoid the app-server's cross-project JSONL scan on the common path.
      // Older servers and empty/uninitialized indexes still get the standard lookup.
      let result: {data:unknown[]}|undefined
      try{
        result=await client.request('thread/list',{...filters,sortKey:'updated_at',useStateDbOnly:true}) as {data:unknown[]}
      }catch{signal.throwIfAborted()}
      if(!result?.data?.length){
        signal.throwIfAborted()
        result=await client.request('thread/list',filters) as {data:unknown[]}
      }
      if(discovered){
        for(const row of result.data){
          const project=codexProject(row)
          if(project)discovered.push(project)
        }
        return {items:[]}
      }
      return {items:result.data.flatMap(row=>{const snapshot=codexSnapshot(row,workspace);return snapshot?[snapshot.entry]:[]})}
    })
  }
}
