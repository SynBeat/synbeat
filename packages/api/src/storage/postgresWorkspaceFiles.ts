import {createHash,randomUUID} from 'node:crypto'
import {basename,dirname,isAbsolute,join,relative,resolve,sep} from 'node:path'
import {closeSync,constants,existsSync,fstatSync,fsyncSync,linkSync,lstatSync,mkdirSync,openSync,opendirSync,readSync,realpathSync,renameSync,rmSync,writeFileSync} from 'node:fs'
import {zipSync} from 'fflate'
import type {WorkspaceFileContext} from '@synbeat/core/postgres'

export class WorkspaceFilesError extends Error {
  constructor(readonly statusCode:403|404|409|413|422|503,message:string) {super(message);this.name='WorkspaceFilesError'}
}
export interface WorkspaceFileEntry {path:string;name:string;is_dir:boolean;size:number;mtime:number}
type Identity={device:number;inode:number;canonical:string}
const sizeLimit=20*1024*1024,previewLimit=256*1024,entryLimit=5000
const changed=()=>new WorkspaceFilesError(409,'工作区或文件已变化，请刷新后重试。')
const forbidden=()=>new WorkspaceFilesError(403,'不允许访问链接、特殊文件或工作区外的路径。')
const tooLarge=()=>new WorkspaceFilesError(413,'文件、目录条目或层级超出限制，请分批处理。')
export function workspaceRelativePath(value:unknown,rootAllowed=false):string {
  if(typeof value!=='string'||(!rootAllowed&&!value)||Buffer.byteLength(value)>2048||isAbsolute(value)||/[\\:\u0000-\u001f\u007f]/.test(value)
    ||value.split('/').length>32||value&&value.split('/').some(p=>!p||p==='.'||p==='..'||/[. ]$/.test(p))) throw forbidden()
  return value
}
/** Bytes remain on the configured shared filesystem. SQL controls ownership and
 * concurrency; this class accepts only trusted, already-authorized contexts.
 * There is no legacy SQLite lookup, persisted JSON catalog or caller path map. */
export class PostgresWorkspaceFiles {
  private readonly root:string
  private readonly identities=new Map<string,Identity>()
  constructor(root:string) {
    if(!isAbsolute(root)) throw new Error('PostgreSQL workspace root must be an absolute existing directory.')
    this.root=resolve(root)
    const identity=this.identity(this.root)
    if(identity.canonical!==this.root) throw new Error('PostgreSQL workspace root must be canonical and cannot traverse symlinks.')
    const stat=lstatSync(this.root)
    if(process.platform!=='win32'&&(stat.uid!==process.geteuid?.()||(stat.mode&0o022)!==0)) throw new Error('PostgreSQL workspace root must be owned by the Hub and not writable by other users.')
    this.identities.set(this.root,identity)
  }
  private identity(path:string):Identity {
    const stat=lstatSync(path)
    if(!stat.isDirectory()||stat.isSymbolicLink()) throw forbidden()
    return {device:stat.dev,inode:stat.ino,canonical:realpathSync(path)}
  }
  private directory(path:string,create=false) {
    const expected=this.identities.get(path)
    if(!expected&&create&&!existsSync(path)) {
      try {mkdirSync(path,{mode:0o700})} catch(error) {if((error as NodeJS.ErrnoException).code!=='EEXIST') throw error}
    }
    const actual=this.identity(path)
    if(actual.canonical!==path||expected&&(actual.device!==expected.device||actual.inode!==expected.inode||actual.canonical!==expected.canonical)) throw changed()
    this.identities.set(path,actual)
    return path
  }
  /** Server-only mount source. Never include this in an HTTP response. */
  source(context:Pick<WorkspaceFileContext,'organizationId'|'workspaceId'>) {
    if(!context.organizationId||!context.workspaceId) throw forbidden()
    this.directory(this.root)
    const parent=this.directory(join(this.root,'spaces'),true)
    const key=createHash('sha256').update(JSON.stringify([context.organizationId,context.workspaceId])).digest('hex')
    return this.directory(join(parent,key),true)
  }
  /** Agent working directory for this room, distinct from the shared /team and
   * all personal projects. Only an authorized runtime supplies this context. */
  roomWorkingSource(context:{organizationId:string;workspaceId:string;systemSessionId:string}) {
    if(!context.organizationId||!context.workspaceId||!context.systemSessionId.startsWith('room:'))throw forbidden()
    this.directory(this.root)
    const parent=this.directory(join(this.root,'room-working'),true)
    const key=createHash('sha256').update(JSON.stringify([context.organizationId,context.workspaceId,context.systemSessionId])).digest('hex')
    return this.directory(join(parent,key),true)
  }
  private fileSource(context:WorkspaceFileContext) {
    if(context.roomWorkingSessionId)return this.roomWorkingSource({...context,systemSessionId:context.roomWorkingSessionId})
    const root=this.source(context)
    // The room sidebar browses shared/; ordinary workspace and My Space routes
    // retain their root. Keep the same workspace fence for both projections.
    return context.roomSharedOnly?this.roomSharedSource(context):root
  }
  /** Only this subtree is mounted at /team; the workspace root is never mounted. */
  roomSharedSource(context:Pick<WorkspaceFileContext,'organizationId'|'workspaceId'>) {
    return this.directory(join(this.source(context),'shared'),true)
  }
  private path(context:WorkspaceFileContext,path:string,rootAllowed=false,createParents=false) {
    return this.pathAt(this.fileSource(context),path,rootAllowed,createParents)
  }
  private pathAt(root:string,path:string,rootAllowed=false,createParents=false) {
    workspaceRelativePath(path,rootAllowed)
    const parts=path?path.split('/'):[]
    let current=root
    for(let i=0;i<parts.length;i++) {
      current=join(current,parts[i])
      let stat:ReturnType<typeof lstatSync>|undefined
      try {stat=lstatSync(current)} catch(error) {if((error as NodeJS.ErrnoException).code!=='ENOENT') throw error}
      if(!stat&&createParents&&i<parts.length-1) {mkdirSync(current,{mode:0o700});stat=lstatSync(current)}
      if(stat&&(stat.isSymbolicLink()||!stat.isDirectory()&&(!stat.isFile()||stat.nlink!==1))) throw forbidden()
      if(i<parts.length-1&&stat&&!stat.isDirectory()) throw changed()
    }
    const part=relative(root,current)
    if(isAbsolute(part)||part==='..'||part.startsWith('..'+sep)) throw forbidden()
    return current
  }
  /** Pin each parent while browsing a Linux workspace that a running task may rename. */
  private withReadDirectory<T>(root:string,path:string,work:(directory:string)=>T):T {
    workspaceRelativePath(path,true)
    if(process.platform!=='linux')return work(this.pathAt(root,path,true))
    const flags=constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_DIRECTORY
    let fd=openSync(root,flags)
    try {
      for(const part of path ? path.split('/') : []){
        const child=join('/proc/self/fd',String(fd),part)
        if(lstatSync(child).isSymbolicLink())throw forbidden()
        const next=openSync(child,flags)
        closeSync(fd);fd=next
      }
      return work('/proc/self/fd/'+fd)
    } finally {closeSync(fd)}
  }
  list(context:WorkspaceFileContext,path='',all=false):WorkspaceFileEntry[] {
    return this.listAt(this.fileSource(context),path,all)
  }
  private listAt(root:string,path='',all=false):WorkspaceFileEntry[] {
    return this.withReadDirectory(root,path,parent=>{
      const directory=opendirSync(parent),entries:WorkspaceFileEntry[]=[]
      let visited=0
      try {
        for(let entry=directory.readSync();entry;entry=directory.readSync()) {
          if(++visited>entryLimit) throw tooLarge()
          if(!all&&entry.name.startsWith('.')) continue
          const child=path?path+'/'+entry.name:entry.name
          workspaceRelativePath(child)
          const stat=lstatSync(join(parent,entry.name))
          if(!stat.isDirectory()&&(!stat.isFile()||stat.nlink!==1))throw forbidden()
          entries.push({path:child,name:entry.name,is_dir:stat.isDirectory(),size:stat.isDirectory()?0:stat.size,mtime:Math.floor(stat.mtimeMs/1000)})
        }
      } finally {directory.closeSync()}
      return entries.sort((a,b)=>Number(b.is_dir)-Number(a.is_dir)||a.name.localeCompare(b.name))
    })
  }
  tree(context:WorkspaceFileContext,path='',all=false) {
    const entries:WorkspaceFileEntry[]=[],pending=[path]
    while(pending.length) {
      for(const entry of this.list(context,pending.pop()!,all)) {
        if(entries.length>=entryLimit) throw tooLarge()
        entries.push(entry);if(entry.is_dir) pending.push(entry.path)
      }
    }
    return entries
  }
  read(context:WorkspaceFileContext,path:string,maximum=previewLimit) {
    return this.readAt(this.fileSource(context),path,maximum)
  }
  private readAt(root:string,path:string,maximum:number) {
    workspaceRelativePath(path)
    return this.withReadDirectory(root,dirname(path)==='.'?'':dirname(path),parent=>{
      const target=join(parent,basename(path)),entry=lstatSync(target)
      if(!entry.isFile()||entry.nlink!==1)throw forbidden()
      const fd=openSync(target,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
      try {
        const before=fstatSync(fd)
        if(!before.isFile()||before.nlink!==1) throw forbidden()
        if(before.size>maximum) throw tooLarge()
        const buffer=Buffer.alloc(Math.min(before.size,maximum)+1);let used=0
        while(used<buffer.length) {const n=readSync(fd,buffer,used,buffer.length-used,null);if(!n)break;used+=n}
        const bytes=buffer.subarray(0,used),after=fstatSync(fd),current=lstatSync(target)
        if(bytes.length>maximum) throw tooLarge()
        if(before.size!==after.size||before.mtimeMs!==after.mtimeMs||before.ctimeMs!==after.ctimeMs||after.nlink!==1
          ||current.ino!==after.ino||current.dev!==after.dev||bytes.length!==after.size) throw changed()
        return bytes
      } finally {closeSync(fd)}
    })
  }
  mkdir(context:WorkspaceFileContext,path:string) {
    const target=this.path(context,path,false,true)
    if(existsSync(target)) throw new WorkspaceFilesError(409,'同名文件或文件夹已存在。')
    mkdirSync(target,{mode:0o700})
  }
  /** Only the trusted workflow worker uses this dedicated output directory.
   * The caller must confirm that all runtime writers have stopped before collecting. */
  prepareRoomDelivery(context:Parameters<PostgresWorkspaceFiles['roomWorkingSource']>[0],path:string,seeds:Array<{name:string;bytes:Buffer}>=[]) {
    const root=this.roomWorkingSource(context),target=this.pathAt(root,path,false,true)
    if(existsSync(target))throw changed()
    mkdirSync(target,{mode:0o700})
    for(const seed of seeds){
      if(seed.bytes.length>sizeLimit)throw tooLarge()
      const destination=this.pathAt(root,path+'/'+seed.name,false,true)
      const fd=openSync(destination,constants.O_CREAT|constants.O_EXCL|constants.O_WRONLY|constants.O_NOFOLLOW,0o600)
      try{writeFileSync(fd,seed.bytes);fsyncSync(fd)}finally{closeSync(fd)}
    }
  }
  collectRoomDelivery(context:Parameters<PostgresWorkspaceFiles['roomWorkingSource']>[0],path:string) {
    const root=this.roomWorkingSource(context),pending=[path],files:Array<{name:string;bytes:Buffer}>=[]
    let entries=0,total=0
    while(pending.length)for(const entry of this.listAt(root,pending.pop()!,true)){
      if(++entries>entryLimit)throw tooLarge()
      if(entry.is_dir){pending.push(entry.path);continue}
      if(files.length>=100)throw tooLarge()
      const bytes=this.readAt(root,entry.path,Math.min(sizeLimit,100*1024*1024-total));total+=bytes.length
      files.push({name:entry.path.slice(path.length+1),bytes})
    }
    return files
  }
  private publish(context:WorkspaceFileContext,path:string,bytes:Uint8Array,replace:boolean) {
    if(bytes.byteLength>sizeLimit) throw tooLarge()
    const target=this.path(context,path,false,true),temp=join(dirname(target),'.'+randomUUID()+'.tmp')
    if(!replace&&existsSync(target)) throw new WorkspaceFilesError(409,'同名文件或文件夹已存在。')
    const fd=openSync(temp,constants.O_CREAT|constants.O_EXCL|constants.O_WRONLY|constants.O_NOFOLLOW,0o600)
    try {
      try {writeFileSync(fd,bytes);fsyncSync(fd)} finally {closeSync(fd)}
      this.path(context,path)
      if(replace) renameSync(temp,target)
      else linkSync(temp,target)
    } finally {rmSync(temp,{force:true})}
    if(process.platform!=='win32') {
      const directory=openSync(dirname(target),constants.O_RDONLY)
      try {fsyncSync(directory)} finally {closeSync(directory)}
    }
    return {path,size:bytes.byteLength}
  }
  create(context:WorkspaceFileContext,path:string,content:string) {
    if(typeof content!=='string'||Buffer.byteLength(content)>previewLimit) throw tooLarge()
    return this.publish(context,path,Buffer.from(content),false)
  }
  upload(context:WorkspaceFileContext,path:string,bytes:Uint8Array) {return this.publish(context,path,bytes,false)}
  publishRoomAttachments(context:WorkspaceFileContext,paths:string[],files:Uint8Array[]) {
    // Chat attachments live only in the room's shared/ tree, one directory per
    // message: attachments/<messageId>/<n>/<name> below the shared/ projection.
    if(!context.roomSharedOnly)throw forbidden()
    const batch=paths[0].split('/').slice(0,2).join('/'),target=this.path(context,batch,false,true)
    if(existsSync(target))throw changed()
    const stage=batch.slice(0,batch.lastIndexOf('/')+1)+'.upload-'+randomUUID()
    this.mkdir(context,stage)
    const directory=this.path(context,stage)
    try {
      for(const [index,path] of paths.entries())this.upload(context,stage+path.slice(batch.length),files[index])
      this.path(context,batch)
      renameSync(directory,target)
      if(process.platform!=='win32'){
        const parent=openSync(dirname(target),constants.O_RDONLY)
        try{fsyncSync(parent)}finally{closeSync(parent)}
      }
    } finally {rmSync(directory,{recursive:true,force:true})}
  }
  shareRoomFile(source:WorkspaceFileContext,destination:WorkspaceFileContext,path:string) {
    const bytes=this.read(source,path,10*1024*1024),sha256=createHash('sha256').update(bytes).digest('hex')
    const published=`shared/published/${sha256}/${basename(path)}`
    const existing=this.changeSetRead(destination,published)
    if(existing&&!existing.equals(bytes))throw changed()
    if(!existing)this.upload(destination,published,bytes)
    return {items:[{path:published,sha256,size:bytes.length}],published:existing?0:1}
  }
  /** Used only behind the SQL change-set fence. Missing files are distinct from
   * unreadable paths, directories, links and oversized files. */
  changeSetRead(context:WorkspaceFileContext,path:string):Buffer|null {
    try{return this.read(context,path,sizeLimit)}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return null;throw error}
  }
  changeSetWrite(context:WorkspaceFileContext,path:string,bytes:Uint8Array|null) {
    if(bytes!==null)return this.publish(context,path,bytes,true)
    const target=this.path(context,path)
    const stat=lstatSync(target)
    if(!stat.isFile()||stat.nlink!==1)throw forbidden()
    rmSync(target)
    if(process.platform!=='win32'){
      const directory=openSync(dirname(target),constants.O_RDONLY)
      try{fsyncSync(directory)}finally{closeSync(directory)}
    }
  }
  update(context:WorkspaceFileContext,path:string,content:string,expected:string) {
    if(typeof content!=='string'||typeof expected!=='string'||Buffer.byteLength(content)>previewLimit||Buffer.byteLength(expected)>previewLimit) throw tooLarge()
    if(!this.read(context,path).equals(Buffer.from(expected))) throw changed()
    return this.publish(context,path,Buffer.from(content),true)
  }
  move(context:WorkspaceFileContext,from:string,to:string) {
    const source=this.path(context,from),target=this.path(context,to),inside=relative(source,target)
    if(!inside||!isAbsolute(inside)&&inside!=='..'&&!inside.startsWith('..'+sep)) throw new WorkspaceFilesError(422,'不能将文件夹移入自身。')
    if(existsSync(target)) throw new WorkspaceFilesError(409,'目标文件或文件夹已存在。')
    if(lstatSync(source).isDirectory()) this.tree(context,from,true)
    this.path(context,to,false,true)
    renameSync(source,target)
    return {from_path:from,path:to}
  }
  remove(context:WorkspaceFileContext,path:string) {
    const target=this.path(context,path)
    if(lstatSync(target).isDirectory()) this.tree(context,path,true)
    // path() has resolved and checked the absolute target under this workspace;
    // root deletion is forbidden and links/special files were rejected above.
    rmSync(target,{recursive:true})
    return {deleted:path}
  }
  download(context:WorkspaceFileContext,path:string) {
    workspaceRelativePath(path)
    const filename=basename(path),folder=this.withReadDirectory(this.fileSource(context),dirname(path)==='.'?'':dirname(path),parent=>lstatSync(join(parent,filename)).isDirectory())
    if(!folder) return {bytes:this.read(context,path,sizeLimit),filename}
    const files:Record<string,Uint8Array>=Object.create(null);let size=0
    files[filename+'/']=new Uint8Array()
    for(const entry of this.tree(context,path)) {
      const key=filename+'/'+entry.path.slice(path.length+1)
      if(entry.is_dir) files[key+'/']=new Uint8Array()
      else {const bytes=this.read(context,entry.path,sizeLimit-size);size+=bytes.byteLength;files[key]=bytes}
    }
    return {bytes:zipSync(files,{level:1}),filename:filename+'.zip'}
  }
}
