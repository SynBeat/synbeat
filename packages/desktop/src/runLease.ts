import { createHash } from 'node:crypto'
import { link, lstat, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { LocalDataError } from './privateStore.js'
import { tmpdir } from 'node:os'
import { realpathSync } from 'node:fs'

const validRoot=(root:unknown):root is string=>typeof root==='string'&&dirname(root)===(process.platform==='win32'?realpathSync(tmpdir()):'/private/tmp')&&/^ax-run-[A-Za-z0-9]+$/.test(basename(root))
const absent=async(path:string)=>{try{await stat(path);return false}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return true;throw error}}
const alive=(pid:unknown)=>{if(!Number.isSafeInteger(pid)||Number(pid)<2)return true;try{process.kill(Number(pid),0);return true}catch(error){return(error as NodeJS.ErrnoException).code!=='ESRCH'}}

/** One private Agent per profile. The single-instance desktop and in-memory run gate serialize callers. */
export async function acquireRunLease(stateRoot:string,agentId:string,root:string,waitMs=2500):Promise<string>{
  const path=join(stateRoot,createHash('sha256').update(agentId).digest('hex')+'.lease')
  await writeFile(join(root,'lease.json'),JSON.stringify({root,ownerPid:process.pid}),{mode:0o600,flag:'wx'})
  const deadline=Date.now()+waitMs
  while(true){
    try{await link(join(root,'lease.json'),path);return path}catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error}
    const file=await lstat(path).catch(error=>{if(error.code==='ENOENT')return undefined;throw error})
    if(!file)continue
    if(!file.isFile()||file.isSymbolicLink()||process.platform!=='win32'&&(file.uid!==process.getuid?.()||file.mode&0o077))throw new LocalDataError(409,'上次运行未完成清理，暂时无法启动。')
    let previous:{root?:unknown;ownerPid?:unknown}
    try{previous=JSON.parse(await readFile(path,'utf8'))}catch{throw new LocalDataError(409,'上次运行未完成清理，暂时无法启动。')}
    if(!validRoot(previous.root))throw new LocalDataError(409,'上次运行未完成清理，暂时无法启动。')
    // Never kill a saved PID. Only reclaim resources known to predate any launch, or already gone.
    if(await absent(previous.root)||(!alive(previous.ownerPid)&&await absent(join(previous.root,'launch.json')))){
      await rm(previous.root,{recursive:true,force:true});await releaseRunLease(path,previous.root);continue
    }
    if(Date.now()>=deadline)throw new LocalDataError(409,'上次运行仍在结束，请稍后重试。')
    await new Promise(resolve=>setTimeout(resolve,50))
  }
}

export async function releaseRunLease(path:string,root:string){
  try{const marker=JSON.parse(await readFile(path,'utf8'));if(marker.root===root)await unlink(path)}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error}
}
