import {randomUUID} from 'node:crypto'
import {constants} from 'node:fs'
import {chmod,lstat,mkdir,open,readdir,realpath,rename,rm,writeFile} from 'node:fs/promises'
import {dirname,isAbsolute,join,relative,resolve,sep} from 'node:path'
type Identity={dev:number;ino:number}
const changed=()=>new Error('The immutable file cache is unavailable or changed.')
/** Verified server-owned cache shared by skills and immutable work documents.
 * No path is inside an Agent's writable workspace. Callers enforce byte budgets. */
export class ImmutableFileCache {
  private readonly root:string
  private identity?:Identity
  constructor(root:string){
    if(!isAbsolute(root))throw new Error('Immutable file cache root must be absolute.')
    this.root=resolve(root)
  }
  private async checkRoot(){
    await mkdir(this.root,{recursive:true,mode:0o700})
    const stat=await lstat(this.root)
    if(!stat.isDirectory()||stat.isSymbolicLink()||await realpath(this.root)!==this.root
      ||this.identity&&(stat.dev!==this.identity.dev||stat.ino!==this.identity.ino)
      ||process.platform!=='win32'&&(stat.uid!==process.geteuid?.()||(stat.mode&0o022)!==0))throw changed()
    this.identity={dev:stat.dev,ino:stat.ino}
  }
  private inside(path:string){const rel=relative(this.root,path);if(!rel||isAbsolute(rel)||rel==='..'||rel.startsWith('..'+sep))throw changed();return path}
  private async verify(root:string,files:Map<string,Buffer>,signal:AbortSignal){
    const expectedDirs=new Set(['']),expectedFiles=new Set(files.keys()),found=new Set<string>()
    for(const name of files.keys()){const parts=name.split('/');for(let i=1;i<parts.length;i++)expectedDirs.add(parts.slice(0,i).join('/'))}
    const pending=['']
    while(pending.length){
      signal.throwIfAborted();const directory=pending.pop()!,path=directory?join(root,...directory.split('/')):root,stat=await lstat(path)
      if(!stat.isDirectory()||stat.isSymbolicLink()||await realpath(path)!==path)throw changed()
      const entries=await readdir(path)
      if(entries.length>5000)throw changed()
      for(const entry of entries){
        const name=directory?directory+'/'+entry:entry,target=join(path,entry),st=await lstat(target)
        if(st.isDirectory()){if(!expectedDirs.has(name)||st.isSymbolicLink())throw changed();pending.push(name);continue}
        const expected=files.get(name)
        if(!expectedFiles.has(name)||!expected||!st.isFile()||st.isSymbolicLink()||st.nlink!==1||st.size!==expected.length)throw changed()
        const file=await open(target,constants.O_RDONLY|constants.O_NOFOLLOW)
        try{
          const opened=await file.stat()
          if(!opened.isFile()||opened.nlink!==1||opened.dev!==st.dev||opened.ino!==st.ino||opened.size!==expected.length)throw changed()
          const bytes=Buffer.alloc(expected.length+1);let used=0
          while(used<bytes.length){signal.throwIfAborted();const {bytesRead}=await file.read(bytes,used,bytes.length-used,used);if(!bytesRead)break;used+=bytesRead}
          if(used!==expected.length||!bytes.subarray(0,used).equals(expected))throw changed()
        }finally{await file.close()}
        found.add(name)
      }
    }
    if(found.size!==files.size)throw changed()
  }
  async materialize(sha256:string,files:Map<string,Buffer>,signal:AbortSignal){
    if(!/^[a-f0-9]{64}$/.test(sha256)||files.size>5000||[...files.keys()].some(n=>!n||/[\\:\u0000-\u001f\u007f]/.test(n)||n.split('/').some(p=>!p||p==='.'||p==='..')))throw changed()
    await this.checkRoot();signal.throwIfAborted()
    const target=this.inside(join(this.root,sha256)),existing=await lstat(target).catch(error=>{if(error.code==='ENOENT')return null;throw error})
    if(existing){await this.verify(target,files,signal);await chmod(target,0o555);return target}
    const temporary=this.inside(join(this.root,'.building-'+randomUUID()));await mkdir(temporary,{mode:0o700})
    const directories=new Set([temporary])
    try{
      for(const [name,bytes] of files){
        signal.throwIfAborted();const path=join(temporary,...name.split('/'));await mkdir(dirname(path),{recursive:true,mode:0o700})
        let parent=dirname(path);while(parent!==temporary){directories.add(parent);parent=dirname(parent)}
        await writeFile(path,bytes,{flag:'wx',mode:0o444})
      }
      // macOS requires write permission on the directory itself to rename it.
      // Leave the root writable until publication under the server-only cache root.
      for(const path of [...directories].sort((a,b)=>b.length-a.length))if(path!==temporary)await chmod(path,0o555)
      await this.checkRoot();signal.throwIfAborted()
      try{await rename(temporary,target)}catch(error){if(!['EEXIST','ENOTEMPTY','EPERM'].includes((error as NodeJS.ErrnoException).code??''))throw error}
      await this.verify(target,files,signal);await chmod(target,0o555);return target
    }finally{
      // Only the fresh, UUID-named directory created above can be removed.
      await this.checkRoot();this.inside(temporary)
      const leftover=await lstat(temporary).catch(error=>{if(error.code==='ENOENT')return null;throw error})
      if(leftover){
        if(!leftover.isDirectory()||leftover.isSymbolicLink())throw changed()
        for(const path of directories){const stat=await lstat(path);if(!stat.isDirectory()||stat.isSymbolicLink())throw changed();await chmod(path,0o700)}
        await rm(temporary,{recursive:true,force:true})
      }
    }
  }
}
