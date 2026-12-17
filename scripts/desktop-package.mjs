import { releaseBase, version } from './desktop-version.mjs'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { copyDesktopDependencies } from './desktop-dependencies.mjs'

const repo=fileURLToPath(new URL('..',import.meta.url)),desktop=join(repo,'packages/desktop')
if(process.platform==='win32'){await import('./desktop-package-windows.mjs');process.exit(0)}
const pins=JSON.parse(await readFile(join(desktop,'runtime-pins.json'),'utf8'))
const pin=pins.node[`${process.platform}-${process.arch}`]
if(!pin || process.platform!=='darwin')throw new Error('Desktop preview packaging is qualified for macOS arm64 only.')
const destination=join(repo,'dist/desktop'),app=join(destination,'SynBeat.app')
const stage=await mkdtemp(join(await mkdir(destination,{recursive:true}).then(()=>destination),'stage-'))
const stagedApp=join(stage,'SynBeat.app')
const require=createRequire(join(desktop,'package.json'))
const run=(command,args)=>{const result=spawnSync(command,args,{encoding:'utf8',env:{PATH:'/usr/bin:/bin:/usr/sbin:/sbin'}});if(result.status!==0)throw new Error(`Packaging command failed: ${command}\n${result.stderr?.slice(-1500)}`);return result.stdout}
const digest=async path=>{const hash=createHash('sha256');for await(const chunk of createReadStream(path))hash.update(chunk);return hash.digest('hex')}
try {
  const cache=join(repo,'dist/desktop-cache');await mkdir(cache,{recursive:true})
  const archive=join(cache,pin.archive)
  if(await digest(archive).catch(()=>undefined)!==pin.sha256){
    const response=await fetch(`https://nodejs.org/dist/v${pins.node.version}/${pin.archive}`,{redirect:'error',signal:AbortSignal.timeout(120_000)})
    if(!response.ok)throw new Error('Official Node archive download failed.')
    const chunks=[];let bytes=0
    for await(const chunk of response.body){bytes+=chunk.length;if(bytes>100*1024*1024)throw new Error('Node archive is too large.');chunks.push(chunk)}
    const buffer=Buffer.concat(chunks)
    if(createHash('sha256').update(buffer).digest('hex')!==pin.sha256)throw new Error('Official Node archive checksum mismatch.')
    await writeFile(archive,buffer,{mode:0o600})
  }
  const electronRoot=dirname(dirname(dirname(require('electron'))))
  await cp(electronRoot,stagedApp,{recursive:true,verbatimSymlinks:true})
  const resources=join(stagedApp,'Contents/Resources'),appSource=join(resources,'app'),runtime=join(resources,'team-runtime')
  await cp(join(desktop,'assets/SynBeat.icns'),join(resources,'SynBeat.icns'))
  await rm(join(resources,'default_app.asar'),{force:true})
  await mkdir(join(runtime,'bin'),{recursive:true})
  const nodeSource=pin.archive.replace(/\.tar\.gz$/,'')
  run('/usr/bin/tar',['-xzf',archive,'-C',stage,`${nodeSource}/bin/node`,`${nodeSource}/LICENSE`])
  await cp(join(stage,nodeSource,'bin/node'),join(runtime,'bin/node'));await chmod(join(runtime,'bin/node'),0o755)
  const libraries=run('/usr/bin/otool',['-L',join(runtime,'bin/node')]).split('\n').slice(1).filter(line=>line.trim())
  if(libraries.some(line=>!/^\s*\/(System|usr\/lib)\//.test(line)))throw new Error('Node depends on an unpackaged host library.')
  const identity=JSON.parse(run(join(runtime,'bin/node'),['-p','JSON.stringify({version:process.versions.node,platform:process.platform,arch:process.arch})']))
  if(identity.version!==pins.node.version || identity.platform!==process.platform || identity.arch!==process.arch)throw new Error('Node distribution identity mismatch.')
  await mkdir(join(runtime,'licenses'),{recursive:true});await cp(join(stage,nodeSource,'LICENSE'),join(runtime,'licenses/Node-LICENSE'))
  const graph=await copyDesktopDependencies(repo,runtime)
  const pythonRoot=`cpython-3.12.13-macos-${process.arch==='arm64'?'aarch64':'x86_64'}-none`
  await mkdir(join(runtime,'engines/python'),{recursive:true})
  await cp(join(repo,'dist/native-harnesses/opencode'),join(runtime,'engines/opencode'),{recursive:true,verbatimSymlinks:true})
  await cp(join(repo,'dist/native-harnesses/python',pythonRoot),join(runtime,'engines/python',pythonRoot),{recursive:true,verbatimSymlinks:true})
  await writeFile(join(runtime,'package.json'),JSON.stringify({private:true,type:'module'}))
  await writeFile(join(runtime,'packages.json'),JSON.stringify(graph,null,2))
  // Exercise the native loader with the exact bundled Node before declaring DSH capability.
  run(join(runtime,'bin/node'),['--input-type=module','-e',`import {createRequire} from 'node:module';const require=createRequire(${JSON.stringify(join(runtime,'node_modules/@deepseek-ai/dsh/package.json'))});require('node-addon-require-builtin').getBindingInfo();`])
  await mkdir(appSource,{recursive:true});await cp(join(desktop,'dist'),join(appSource,'dist'),{recursive:true})
  await writeFile(join(appSource,'package.json'),JSON.stringify({name:'synbeat',version,releaseBase,private:true,main:'dist/main.cjs'}))
  await cp(join(desktop,'trusted-hubs.json'),join(appSource,'trusted-hubs.json')).catch(error=>{if(error.code!=='ENOENT')throw error})
  const {symlink}=await import('node:fs/promises');await symlink('../team-runtime/node_modules',join(appSource,'node_modules'))
  const plist=join(stagedApp,'Contents/Info.plist')
  run('/usr/libexec/PlistBuddy',['-c','Delete :ElectronAsarIntegrity',plist])
  await rename(join(stagedApp,'Contents/MacOS/Electron'),join(stagedApp,'Contents/MacOS/SynBeat'))
  for(const [key,value] of Object.entries({CFBundleExecutable:'SynBeat',CFBundleDisplayName:'SynBeat',CFBundleName:'SynBeat',CFBundleIconFile:'SynBeat.icns',CFBundleIdentifier:'app.synbeat.team.preview',CFBundleShortVersionString:version,CFBundleVersion:version})){
    const exists=spawnSync('/usr/libexec/PlistBuddy',['-c',`Print :${key}`,plist],{stdio:'ignore'}).status===0
    run('/usr/libexec/PlistBuddy',['-c',exists?`Set :${key} ${value}`:`Add :${key} string ${value}`,plist])
  }
  // Local preview only. Developer ID signing and notarization are separate release gates.
  run('/usr/bin/codesign',['--force','--deep','--sign','-','--preserve-metadata=entitlements',stagedApp])
  const files={},links={}
  async function inventory(directory){for(const entry of await readdir(directory,{withFileTypes:true})){const path=join(directory,entry.name),key=relative(runtime,path);if(entry.isSymbolicLink()){const target=await readlink(path);const resolved=await realpath(path);if(isAbsolute(target)||!resolved.startsWith(runtime+'/'))throw new Error(`Package dependency escapes the runtime: ${key}`);links[key]=target}else if(entry.isDirectory())await inventory(path);else if(entry.isFile())files[key]=await digest(path);else throw new Error('Unexpected package resource.')}}
  await inventory(runtime)
  await writeFile(join(runtime,'runtime-manifest.json'),JSON.stringify({version:1,channel:'preview',platform:process.platform,arch:process.arch,harnesses:['pi','dsh','opencode','hermes'],opencodeVersion:'1.19.5',hermesVersion:'0.19.0',dshVersion:'0.2.0-rc.2',nodeVersion:pins.node.version,nodeArchiveSha256:pin.sha256,nodeSource:`https://nodejs.org/dist/v${pins.node.version}/${pin.archive}`,files,links},null,2))
  // The manifest itself is part of the app's ad-hoc resource seal.
  run('/usr/bin/codesign',['--force','--sign','-','--preserve-metadata=entitlements',stagedApp])
  run('/usr/bin/codesign',['--verify','--deep','--strict',stagedApp])
  await rm(app,{recursive:true,force:true});await rename(stagedApp,app)
  console.log(JSON.stringify({app,platform:process.platform,arch:process.arch,node:pins.node.version,packages:graph.packages.length,files:Object.keys(files).length,signing:'ad-hoc preview; not Developer ID or notarized'},null,2))
} finally {await rm(stage,{recursive:true,force:true})}
