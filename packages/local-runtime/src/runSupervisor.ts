/** Trusted out-of-sandbox owner of exactly one SRT process group. No tool-facing control API. */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { lstat, readFile, realpath, rm, unlink } from 'node:fs/promises'
import { Socket } from 'node:net'
import { basename, dirname, join } from 'node:path'

interface Launch {
  executable:string;cli:string;command:string;cwd:string;env:Record<string,string>;timeoutMs:number;leasePath?:string;internalPort?:number;listenerLauncher?:string
}

async function main() {
  const root=process.argv[2]
  if(!root || dirname(root)!=='/private/tmp' || !/^ax-run-[A-Za-z0-9]+$/.test(basename(root)))throw new Error('Invalid run resource root.')
  const stat=await lstat(root)
  if(!stat.isDirectory() || stat.isSymbolicLink() || stat.uid!==process.getuid?.() || stat.mode&0o077 || await realpath(root)!==root)throw new Error('Unsafe run resource root.')
  // fd 3 belongs only to the desktop owner. It is deliberately not inherited by SRT/tools.
  const control=new Socket({fd:3,readable:true,writable:true})
  let child:ChildProcessWithoutNullStreams|undefined,reason:'cancelled'|'timeout'|'owner-lost'|undefined
  let reaped:Promise<{code:number;signal:string|null}>|undefined,childClosed=false
  let finished=false,killTimer:ReturnType<typeof setTimeout>|undefined,timeout:ReturnType<typeof setTimeout>|undefined
  const signalGroup=(signal:NodeJS.Signals)=>{if(child?.pid)try{process.kill(-child.pid,signal)}catch(error){if((error as NodeJS.ErrnoException).code!=='ESRCH')throw error}}
  const stop=(why:NonNullable<typeof reason>)=>{
    if(finished || reason)return
    reason=why
    if(child){signalGroup('SIGTERM');killTimer=setTimeout(()=>signalGroup('SIGKILL'),1000)}
  }
  control.on('end',()=>stop('owner-lost'));control.on('error',()=>stop('owner-lost'))
  control.on('data',()=>stop('cancelled')) // Only a stop signal is accepted, never executable/config/PID input.
  process.on('SIGTERM',()=>stop('cancelled'));process.on('SIGINT',()=>stop('cancelled'))
  process.stdout.on('error',()=>stop('owner-lost'));process.stderr.on('error',()=>stop('owner-lost'))
  let code=1,signal:string|null=null
  let leasePath:string|undefined
  try {
    const input=JSON.parse(await readFile(join(root,'launch.json'),'utf8')) as Launch
    leasePath=input.leasePath
    if(!Number.isSafeInteger(input.timeoutMs)||input.timeoutMs<0||input.timeoutMs>86400000)throw new Error('Invalid run deadline.')
    if(!reason){
      child=spawn(input.executable,input.internalPort?[input.listenerLauncher!,root]:[input.cli,'--settings',join(root,'policy.json'),'-c',input.command],{cwd:input.cwd,env:input.env,detached:true,stdio:['pipe','pipe','pipe']})
      const launched=child
      reaped=new Promise((resolve,reject)=>{
        launched.once('error',reject)
        launched.once('spawn',()=>{if(!control.destroyed)control.write(JSON.stringify({type:'started',version:1})+'\n')})
        launched.once('exit',()=>signalGroup('SIGKILL'))
        launched.once('close',(code,signal)=>{childClosed=true;resolve({code:code??1,signal})})
      })
      void reaped.catch(()=>undefined)
      child.stdin.on('error',()=>undefined)
      // A command may run with stdin closed. Only the control socket tracks the owner.
      process.stdin.pipe(child.stdin)
      child.stdout.pipe(process.stdout,{end:false});child.stderr.pipe(process.stderr,{end:false})
      if(input.timeoutMs>0)timeout=setTimeout(()=>stop('timeout'),input.timeoutMs)
      const result=await reaped
      code=result.code;signal=result.signal
    }
  } finally {
    finished=true
    if(child && !childClosed){signalGroup('SIGKILL');await reaped?.catch(()=>undefined)}
    if(timeout)clearTimeout(timeout)
    if(killTimer)clearTimeout(killTimer)
    process.stdin.unpipe();process.stdin.pause()
    let cleanupFailed=false
    if(leasePath&&/^[a-f0-9]{64}\.lease$/.test(basename(leasePath))){
      try{const marker=JSON.parse(await readFile(leasePath,'utf8'));if(marker.root===root)await unlink(leasePath)}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')cleanupFailed=true}
    }
    try{await rm(root,{recursive:true,force:true})}catch{cleanupFailed=true}
    const result={type:'finished',exitCode:cleanupFailed?1:reason==='timeout'?124:reason?130:code,signal,...(reason?{reason}:{})}
    if(!control.destroyed)await new Promise<void>(resolve=>{control.end(JSON.stringify(result)+'\n',resolve);control.once('error',()=>resolve())})
    control.destroy()
  }
}

void main().catch(()=>{process.exitCode=1})
