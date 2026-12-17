import { afterEach, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { chmod, cp, link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { verifyRuntimeBundle } from './runtimeBundle.js'

const roots:string[]=[]
afterEach(async()=>{for(const root of roots.splice(0))await rm(root,{recursive:true,force:true})})
async function fixture(){
  const parent=await realpath(await mkdtemp(join(tmpdir(),'ax-bundle-test-')));roots.push(parent)
  const root=join(parent,'runtime'),files:Record<string,string>={}
  for(const name of ['bin/node','.packages/executor/dist/bin.js','.packages/executor/dist/unixModelFetch.js']){
    const path=join(root,name),content=`fixture:${name}`;await mkdir(dirname(path),{recursive:true});await writeFile(path,content)
    files[name]=createHash('sha256').update(content).digest('hex')
  }
  await chmod(join(root,'bin/node'),0o755)
  await mkdir(join(root,'node_modules/@synbeat'),{recursive:true})
  await symlink('../../.packages/executor',join(root,'node_modules/@synbeat/runtime-executor'))
  const manifest={version:1,channel:'preview',platform:process.platform,arch:process.arch,harnesses:['pi'],nodeVersion:'24.22.1',files,links:{'node_modules/@synbeat/runtime-executor':'../../.packages/executor'}}
  const save=async()=>writeFile(join(root,'runtime-manifest.json'),JSON.stringify(manifest))
  await save();return{root,parent,manifest,save}
}
describe.skipIf(process.platform==='win32')('macOS linked runtime integrity boundary',()=>{
  it('opens a complete relocated bundle using only its own runtime root',async()=>{
    const f=await fixture(),relocated=join(f.parent,'Relocated App','runtime')
    await cp(f.root,relocated,{recursive:true,verbatimSymlinks:true})
    const bundle=await verifyRuntimeBundle(relocated)
    expect(bundle.runtimeRoots).toEqual([relocated]);expect(bundle.executable).toBe(join(relocated,'bin/node'))
    expect(bundle.entrypoint).toBe(join(relocated,'.packages/executor/dist/bin.js'))
  })
  it('rejects changed, missing and unlisted executable resources',async()=>{
    for(const kind of ['changed','missing','added']){
      const f=await fixture(),path=join(f.root,'bin/node')
      if(kind==='changed')await writeFile(path,'tampered')
      if(kind==='missing')await rm(path)
      if(kind==='added')await writeFile(join(f.root,'extra.js'),'unexpected')
      await expect(verifyRuntimeBundle(f.root)).rejects.toThrow(/integrity|incomplete/)
    }
  })
  it('rejects dependency links that escape the bundle and linked executable files',async()=>{
    const f=await fixture(),path=join(f.root,'node_modules/@synbeat/runtime-executor')
    await rm(path);await symlink(f.parent,path)
    await expect(verifyRuntimeBundle(f.root)).rejects.toThrow('escapes')
    const g=await fixture();await link(join(g.root,'bin/node'),join(g.parent,'host-link'))
    await expect(verifyRuntimeBundle(g.root)).rejects.toThrow('Unsupported runtime resource')
  })
  it('requires a pinned, manifested DSH executable before declaring DSH capability',async()=>{
    const f=await fixture()
    const manifest=f.manifest as any;manifest.harnesses=['pi','dsh'];manifest.dshVersion='0.2.0-rc.2';await f.save()
    await expect(verifyRuntimeBundle(f.root)).rejects.toThrow()
    for(const [name,content]of Object.entries({'node_modules/@deepseek-ai/dsh/lib/bin.js':'fixture DSH','node_modules/@deepseek-ai/dsh/package.json':JSON.stringify({version:'0.2.0-rc.2'})})){
      await mkdir(dirname(join(f.root,name)),{recursive:true});await writeFile(join(f.root,name),content);manifest.files[name]=createHash('sha256').update(content).digest('hex')
    }
    await f.save();expect((await verifyRuntimeBundle(f.root)).harnesses).toEqual(['pi','dsh'])
    manifest.dshVersion='unverified';await f.save();await expect(verifyRuntimeBundle(f.root)).rejects.toThrow('DSH version')
  })
  it('rejects incompatible platforms and unsafe manifest paths',async()=>{
    const f=await fixture()
    await expect(verifyRuntimeBundle(f.root,'linux','x64')).rejects.toThrow('Unsupported')
    f.manifest.files['../outside']='a'.repeat(64);await f.save()
    await expect(verifyRuntimeBundle(f.root)).rejects.toThrow('Invalid runtime file')
    expect(await readFile(join(f.root,'bin/node'),'utf8')).toContain('fixture')
  })
})
