/** Prepare project-owned, pinned native engines; no global Python/Node install changes. */
import {spawnSync} from 'node:child_process'
import {existsSync} from 'node:fs'
import {mkdir,cp,chmod,realpath,open,mkdtemp,rename,rm} from 'node:fs/promises'
import {join,dirname} from 'node:path'
import {fileURLToPath} from 'node:url'
const repo=fileURLToPath(new URL('..',import.meta.url)),root=join(repo,'dist/native-harnesses')
// The initial Windows bundle advertises Pi only; no unverified engine downloads.
if(process.platform==='win32'){console.log('Windows preview runtime: Pi');process.exit(0)}
if(process.platform!=='darwin'||!['arm64','x64'].includes(process.arch))throw new Error('Desktop native engines require macOS arm64/x64')
const run=(exe,args,options={})=>{const result=spawnSync(exe,args,{cwd:repo,encoding:'utf8',...options});if(result.status!==0)throw new Error(`${exe} failed: ${result.stderr||result.error||result.status}`);return result.stdout?.trim()||''}
const env={...process.env,UV_CACHE_DIR:join(repo,'dist/uv-cache'),UV_PYTHON_BIN_DIR:join(root,'bin')}
await mkdir(root,{recursive:true})
const opencodeVersion = '1.19.5'
const binary=join(root,'opencode/opencode')
const hasVersion = path => {
 const result = spawnSync(path, ['--version'], {encoding:'utf8', timeout:5000})
 return result.status === 0 && result.stdout.trim() === opencodeVersion
}
async function nativeBinary(path){
 if(!path||!existsSync(path))return undefined
 path=await realpath(path)
 const handle=await open(path,'r'),header=Buffer.alloc(4)
 try{await handle.read(header,0,4,0)}finally{await handle.close()}
 if(['cffaedfe','feedfacf','cafebabe','bebafeca','cafebabf','bfbafeca'].includes(header.toString('hex')))return path
 const sibling=join(dirname(path),'opencode.exe')
 return sibling!==path?nativeBinary(sibling):undefined
}
if(!hasVersion(binary)){
 let source=await nativeBinary(process.env.SYNBEAT_OPENCODE_BIN||spawnSync('which',['opencode'],{encoding:'utf8'}).stdout?.trim())
 if(!source||!hasVersion(source)){
  const install=join(repo,'dist/opencode-install')
  run('npm',['install','--prefix',install,'--no-audit','--no-fund',`opencode-ai@${opencodeVersion}`],{stdio:'inherit'})
  source=await nativeBinary(join(install,'node_modules/.bin/opencode'))
 }
 if(!source||!hasVersion(source))throw new Error(`OpenCode ${opencodeVersion} native binary is unavailable`)
 await mkdir(dirname(binary),{recursive:true})
 const staging=await mkdtemp(join(dirname(binary),'.prepare-'))
 try{
  const staged=join(staging,'opencode')
  await cp(source,staged,{dereference:true})
  await chmod(staged,0o755)
  await rename(staged,binary)
 }finally{await rm(staging,{recursive:true,force:true})}
}
if(!hasVersion(binary))throw new Error('OpenCode version mismatch')
await cp(join(repo,'scripts/licenses/OpenCode-LICENSE.txt'),join(root,'opencode/LICENSE.txt'))
const python=join(root,`python/cpython-3.12.13-macos-${process.arch==='arm64'?'aarch64':'x86_64'}-none/bin/python3.12`)
if(!existsSync(python))run('uv',['python','install','3.12.13','--install-dir',join(root,'python')],{env,stdio:'inherit'})
const installed=spawnSync(python,['-I','-c','import importlib.metadata; assert importlib.metadata.version("hermes-agent")=="0.19.0"; import anthropic, acp'],{encoding:'utf8'})
if(installed.status!==0)run('uv',['pip','install','--python',python,'--system','--break-system-packages','-r',join(repo,'scripts/desktop-hermes-requirements.txt')],{env,stdio:'inherit'})
run(python,['-I','-c','import importlib.metadata; assert importlib.metadata.version("hermes-agent")=="0.19.0"; import anthropic, acp'])
console.log(`Desktop native engines ready: OpenCode ${opencodeVersion}, Hermes 0.19.0 / Python 3.12.13`)
