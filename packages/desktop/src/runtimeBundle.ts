import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, readFile, readdir, readlink, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

export interface RuntimeBundle {
  root:string;executable:string;entrypoint:string;toolEntrypoint?:string;preload:string;runtimeRoots:string[];nodeVersion:string;harnesses:string[]
}
const within = (root:string,path:string) => { const part=relative(root,path); return !part || (!isAbsolute(part) && part!=='..' && !part.startsWith(`..${sep}`)) }
const safePath = (value:unknown):value is string => typeof value==='string' && Boolean(value) && !isAbsolute(value) && !/[\\:\0]/.test(value) && value.split('/').every(part=>part && part!=='.' && part!=='..')
const manifestPath = (value:string) => value.split(sep).join('/')
async function hash(path:string,size:number) {
  const digest=createHash('sha256')
  if(size<=128*1024)digest.update(await readFile(path))
  else for await(const chunk of createReadStream(path,{highWaterMark:512*1024}))digest.update(chunk)
  return digest.digest('hex')
}

/** Integrity checks detect damaged preview bundles; distribution authenticity still requires signing. */
export async function verifyRuntimeBundle(path:string, platform=process.platform, arch=process.arch):Promise<RuntimeBundle> {
  if ((await lstat(path)).isSymbolicLink()) throw new Error('Runtime root cannot be a symlink.')
  const root=await realpath(path)
  const trace=(stage:string,count:number)=>{if(process.env.SYNBEAT_DESKTOP_INTEGRITY_TRACE==='1')console.info('Runtime integrity:',stage,count)}
  trace('start',0)
  const manifest=JSON.parse(await readFile(join(root,'runtime-manifest.json'),'utf8'))
  if (manifest.version!==1 || manifest.platform!==platform || manifest.arch!==arch || manifest.channel!=='preview' || !Array.isArray(manifest.harnesses)||!manifest.harnesses.includes('pi')||manifest.harnesses.some((kind:string)=>!['pi','dsh','opencode','hermes'].includes(kind))||new Set(manifest.harnesses).size!==manifest.harnesses.length
    || typeof manifest.nodeVersion!=='string' || !/^24\.\d+\.\d+$/.test(manifest.nodeVersion)
    || !manifest.files || typeof manifest.files!=='object' || Array.isArray(manifest.files)
    || !manifest.links || typeof manifest.links!=='object' || Array.isArray(manifest.links)) throw new Error('Unsupported desktop runtime manifest.')
  for (const [name,digest] of Object.entries(manifest.files)) if (!safePath(name) || typeof digest!=='string' || !/^[a-f0-9]{64}$/.test(digest)) throw new Error('Invalid runtime file manifest.')
  for (const [name,target] of Object.entries(manifest.links)) if (!safePath(name) || typeof target!=='string' || isAbsolute(target) || !within(root,resolve(root,name,'..',target))) throw new Error('Invalid runtime link manifest.')
  if(platform==='win32'&&(arch!=='x64'||manifest.harnesses.length!==1||manifest.harnesses[0]!=='pi'||Object.keys(manifest.links).length))throw new Error('Windows preview requires a link-free x64 Pi runtime.')
  const seenFiles=new Set<string>(),seenLinks=new Set<string>()
  const checks:Array<{path:string;key:string;size:number}>=[]
  async function inspect(directory:string):Promise<void> {
    const names=await readdir(directory)
    for(let at=0;at<names.length;at+=16){
      const entries=await Promise.all(names.slice(at,at+16).map(async name=>{const path=join(directory,name);return{path,key:manifestPath(relative(root,path)),stat:await lstat(path)}}))
      for (const {path,key,stat} of entries) {
      if (stat.isSymbolicLink()) {
        if (await readlink(path)!==manifest.links[key] || !within(root,await realpath(path))) throw new Error('Runtime dependency escapes its bundle.')
        seenLinks.add(key)
      } else if(stat.isDirectory()) await inspect(path)
      else if(stat.isFile() && stat.nlink===1) {
        if(key==='runtime-manifest.json')continue
        checks.push({path,key,size:stat.size});if(checks.length%1024===0)trace('metadata',checks.length)
      } else throw new Error('Unsupported runtime resource.')
      }
    }
  }
  await inspect(root)
  trace('metadata complete',checks.length)
  // Keep the queue moving while large binaries are read, without a barrier per batch.
  let next=0
  await Promise.all(Array.from({length:Math.min(16,checks.length)},async()=>{
    while(next<checks.length){
      if(next%1024===0)trace('hash',next)
      const {path,key,size}=checks[next++]
      if(await hash(path,size)!==manifest.files[key])throw new Error('Runtime file integrity check failed.')
      seenFiles.add(key)
    }
  }))
  if(seenFiles.size!==Object.keys(manifest.files).length || seenLinks.size!==Object.keys(manifest.links).length)throw new Error('Runtime bundle is incomplete.')
  const locate=async(name:string)=>{const path=await realpath(join(root,name));if(!within(root,path)||!seenFiles.has(manifestPath(relative(root,path))))throw new Error('Missing trusted runtime entrypoint.');return path}
  if(manifest.harnesses.includes('dsh')){
    await locate('node_modules/@deepseek-ai/dsh/lib/bin.js')
    const dsh=JSON.parse(await readFile(await locate('node_modules/@deepseek-ai/dsh/package.json'),'utf8'))
    if(manifest.dshVersion!=='0.2.0-rc.2'||dsh.version!==manifest.dshVersion)throw new Error('Unsupported desktop DSH version.')
  }
  if(manifest.harnesses.includes('opencode')){
    if(manifest.opencodeVersion!=='1.19.5')throw new Error('Unsupported desktop OpenCode version.')
    await locate('engines/opencode/opencode')
  }
  if(manifest.harnesses.includes('hermes')){
    if(manifest.hermesVersion!=='0.19.0')throw new Error('Unsupported desktop Hermes version.')
    await locate(`engines/python/cpython-3.12.13-macos-${arch==='arm64'?'aarch64':'x86_64'}-none/bin/python3.12`)
  }
  const executable=await locate(platform==='win32'?'bin/node.exe':'bin/node')
  if(platform==='win32') {
    await locate('node_modules/@synbeat/local-workspace/dist/windows/SynBeatProcess.exe')
    await locate('node_modules/@synbeat/local-workspace/dist/windows/SynBeatProcess.exe.config')
  }
  else if(!((await lstat(executable)).mode & 0o111))throw new Error('Runtime Node is not executable.')
  const toolWorker=join(root,'node_modules/@synbeat/runtime-executor/dist/tool-worker.js')
  const toolEntrypoint=await lstat(toolWorker).then(()=>locate('node_modules/@synbeat/runtime-executor/dist/tool-worker.js'),error=>{if(error.code==='ENOENT')return undefined;throw error})
  if(toolEntrypoint)await locate('node_modules/@synbeat/runtime-executor/dist/sandboxFileWorker.js')
  return {root,executable,entrypoint:await locate('node_modules/@synbeat/runtime-executor/dist/bin.js'),toolEntrypoint,preload:await locate('node_modules/@synbeat/runtime-executor/dist/unixModelFetch.js'),runtimeRoots:[root],nodeVersion:manifest.nodeVersion,harnesses:manifest.harnesses}
}
