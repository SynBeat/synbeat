import { afterEach, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { verifyRuntimeBundle } from './runtimeBundle.js'

const roots:string[]=[]
afterEach(async()=>{await Promise.all(roots.splice(0).map(path=>rm(path,{recursive:true,force:true})))})
async function fixture(){
  const root=await mkdtemp(join(tmpdir(),'synbeat-win-bundle-'));roots.push(root)
  const files:Record<string,string>={}
  for(const name of ['bin/node.exe','node_modules/@synbeat/runtime-executor/dist/bin.js','node_modules/@synbeat/runtime-executor/dist/unixModelFetch.js','node_modules/@synbeat/local-workspace/dist/windows/SynBeatProcess.exe','node_modules/@synbeat/local-workspace/dist/windows/SynBeatProcess.exe.config']){
    const bytes=Buffer.from(name);await mkdir(dirname(join(root,name)),{recursive:true});await writeFile(join(root,name),bytes);files[name]=createHash('sha256').update(bytes).digest('hex')
  }
  const manifest={version:1,channel:'preview',platform:'win32',arch:'x64',harnesses:['pi'],nodeVersion:'24.22.1',files,links:{}}
  const save=()=>writeFile(join(root,'runtime-manifest.json'),JSON.stringify(manifest))
  await save();return{root,manifest,save}
}
describe('Windows portable runtime',()=>{
  it('opens a link-free manifest with forward slash paths and Windows executables',async()=>{
    const f=await fixture(),bundle=await verifyRuntimeBundle(f.root,'win32','x64')
    expect(bundle.executable).toBe(join(f.root,'bin/node.exe'));expect(bundle.harnesses).toEqual(['pi'])
  })
  it('requires an intact native sandbox helper',async()=>{
    const f=await fixture();await writeFile(join(f.root,'node_modules/@synbeat/local-workspace/dist/windows/SynBeatProcess.exe'),'changed')
    await expect(verifyRuntimeBundle(f.root,'win32','x64')).rejects.toThrow('integrity')
    expect(await readFile(join(f.root,'bin/node.exe'),'utf8')).toBe('bin/node.exe')
  })
  it('declares the standalone file worker only when both trusted worker assets exist',async()=>{
    const f=await fixture()
    expect((await verifyRuntimeBundle(f.root,'win32','x64')).toolEntrypoint).toBeUndefined()
    const entry='node_modules/@synbeat/runtime-executor/dist/tool-worker.js',dependency='node_modules/@synbeat/runtime-executor/dist/sandboxFileWorker.js'
    await writeFile(join(f.root,entry),'fixture entry');f.manifest.files[entry]=createHash('sha256').update('fixture entry').digest('hex');await f.save()
    await expect(verifyRuntimeBundle(f.root,'win32','x64')).rejects.toThrow()
    await writeFile(join(f.root,dependency),'fixture worker');f.manifest.files[dependency]=createHash('sha256').update('fixture worker').digest('hex');await f.save()
    expect((await verifyRuntimeBundle(f.root,'win32','x64')).toolEntrypoint).toBe(join(f.root,entry))
  })
  it('rejects unqualified engines and drive-relative/alternate-stream paths',async()=>{
    const f=await fixture();f.manifest.harnesses.push('dsh');await f.save();await expect(verifyRuntimeBundle(f.root,'win32','x64')).rejects.toThrow('Pi runtime')
    f.manifest.harnesses=['pi'];f.manifest.files['C:host.txt']='a'.repeat(64);await f.save();await expect(verifyRuntimeBundle(f.root,'win32','x64')).rejects.toThrow('Invalid runtime file')
  })
  it('rejects missing, extra and multiply linked executable resources',async()=>{
    for(const mode of ['missing','extra','hardlink']){
      const f=await fixture()
      if(mode==='missing')await rm(join(f.root,'bin/node.exe'))
      if(mode==='extra')await writeFile(join(f.root,'unlisted.exe'),'unexpected')
      if(mode==='hardlink')await link(join(f.root,'bin/node.exe'),join(f.root,'alias.exe'))
      await expect(verifyRuntimeBundle(f.root,'win32','x64')).rejects.toThrow(/incomplete|integrity|Unsupported runtime resource/)
    }
  })
  it('rejects an escaping directory junction without requiring Developer Mode',async()=>{
    const f=await fixture(),outside=await fixture()
    await symlink(outside.root,join(f.root,'escape'),process.platform==='win32'?'junction':'dir')
    await expect(verifyRuntimeBundle(f.root,'win32','x64')).rejects.toThrow('escapes')
  })
})
