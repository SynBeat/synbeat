import {createHash} from 'node:crypto'
import {chmod,lstat,mkdtemp,readdir,readFile,realpath,rm,symlink,writeFile} from 'node:fs/promises'
import {basename,dirname,join} from 'node:path'
import {tmpdir} from 'node:os'
import {zipSync} from 'fflate'
import {afterEach,beforeEach,describe,expect,it} from 'vitest'
import type {ExecutionCatalogArtifact} from '@synbeat/core/postgres'
import {PostgresCatalogArtifacts} from './postgresCatalogArtifacts.js'
import type {BlobBackend} from './blobStore.js'
import {PostgresWorkInputs} from './postgresWorkInputs.js'

let root:string
beforeEach(async()=>{root=await realpath(await mkdtemp(join(tmpdir(),'synbeat-sql-skills-')))})
afterEach(async()=>{
  if(dirname(root)!==await realpath(tmpdir())||!basename(root).startsWith('synbeat-sql-skills-')||await realpath(root)!==root)throw new Error('Unexpected fixture directory')
  const writable=async(path:string)=>{const stat=await lstat(path);if(stat.isSymbolicLink())return;await chmod(path,stat.isDirectory()?0o700:0o600);if(stat.isDirectory())for(const entry of await readdir(path))await writable(join(path,entry))}
  await writable(root);await rm(root,{recursive:true,force:true})
})
function fixture(){
  const readme='---\nname: Research\ndescription: Approved research instructions\nid: research\nversion: 1.0\n---\nRead references/guide.txt\n'
  const bytes=Buffer.from(zipSync({'wrapped/SKILL.md':Buffer.from(readme),'wrapped/references/guide.txt':Buffer.from('Approved guide'),'wrapped/scripts/run.py':Buffer.from('print("sandbox only")')}))
  const sha256=createHash('sha256').update(bytes).digest('hex'),ref='catalog/'+sha256+'.zip'
  const artifact:ExecutionCatalogArtifact={skill:{id:'research',version:'1.0',sha256},name:'Research',description:'Approved research instructions',blobRef:ref,size:bytes.length}
  const backend:BlobBackend={name:'local',put:async()=>{throw new Error('unused')},get:async value=>value===ref?bytes:null}
  return {artifact,backend,bytes,readme,cache:new PostgresCatalogArtifacts(join(root,'cache'),backend)}
}
const signal=()=>new AbortController().signal
describe('PostgreSQL immutable skill artifacts',()=>{
  it('materializes only selected input documents, keeps empty files and never exposes blob or host paths',async()=>{
    const bytes=Buffer.from('Selected evidence'),sha256=createHash('sha256').update(bytes).digest('hex'),ref='work-input/'+sha256+'.bin'
    const emptyHash=createHash('sha256').update('').digest('hex'),emptyRef='work-input/'+emptyHash+'.bin'
    const backend:BlobBackend={name:'local',put:async()=>{throw new Error('unused')},get:async(value,max)=>{
      expect(max).toBeGreaterThan(0);return value===ref?bytes:value===emptyRef?Buffer.alloc(0):null
    }}
    const cache=new PostgresWorkInputs(join(root,'inputs'),backend),files=[{name:'refs/evidence.txt',sha256,ref,size:bytes.length},{name:'empty.txt',sha256:emptyHash,ref:emptyRef,size:0}]
    const result=await cache.prepare('d'.repeat(64),files,signal())
    expect(await readFile(join(result.source!.source,'refs/evidence.txt'),'utf8')).toBe('Selected evidence')
    expect(result.prompt).toContain('/inputs/refs/evidence.txt');expect(result.prompt).not.toContain(root);expect(result.prompt).not.toContain(ref)
    expect(await cache.prepare('d'.repeat(64),files.slice().reverse(),signal())).toEqual(result)
    const path=join(result.source!.source,'refs/evidence.txt');await chmod(path,0o600);await writeFile(path,'Altered evidence')
    await expect(cache.prepare('d'.repeat(64),files,signal())).rejects.toThrow('changed')
  })
  it('rejects missing, corrupt, unsafe and over-budget input manifests before mounting',async()=>{
    const bytes=Buffer.from('evidence'),sha256=createHash('sha256').update(bytes).digest('hex'),ref='work-input/'+sha256+'.bin'
    const file={name:'evidence.txt',sha256,ref,size:bytes.length}
    const cache=new PostgresWorkInputs(join(root,'inputs'),{name:'local',put:async()=>{throw new Error('unused')},get:async()=>bytes})
    for(const files of [[{...file,sha256:'a'.repeat(64)}],[{...file,name:'../outside'}],[{...file,size:20*1024*1024+1}],Array(101).fill(file),[file,{...file,name:'EVIDENCE.txt'}]])
      await expect(cache.prepare('d'.repeat(64),files,signal())).rejects.toThrow()
    await expect(cache.prepare(undefined,[file],signal())).rejects.toThrow('manifest')
    await expect(cache.prepare('d'.repeat(64),[],signal())).rejects.toThrow('missing')
    await expect(cache.prepare('d'.repeat(64),[file],AbortSignal.abort())).rejects.toThrow()
    expect(await cache.prepare(undefined,[],signal())).toEqual({prompt:''})
  })
  it('materializes exact packages and provides only sandbox paths in the model prompt',async()=>{
    const f=fixture(),result=await f.cache.prepare([f.artifact],signal())
    expect(result.sources).toMatchObject([{id:'research',version:'1.0',sha256:f.artifact.skill.sha256}])
    expect(await readFile(join(result.sources[0].source,'SKILL.md'),'utf8')).toBe(f.readme)
    expect(await readFile(join(result.sources[0].source,'scripts','run.py'),'utf8')).toBe('print("sandbox only")')
    expect(result.prompt).toContain('/opt/synbeat/skills/'+f.artifact.skill.sha256+'/SKILL.md')
    expect(result.prompt).not.toContain(root)
    expect(await f.cache.prepare([f.artifact],signal())).toEqual(result)
  })
  it('verifies every cached file rather than trusting an install marker or a directory name',async()=>{
    const f=fixture(),result=await f.cache.prepare([f.artifact],signal()),path=join(result.sources[0].source,'references','guide.txt')
    await chmod(path,0o600);await writeFile(path,'Replaced guide')
    await expect(f.cache.prepare([f.artifact],signal())).rejects.toThrow('changed')
    expect(await readFile(path,'utf8')).toBe('Replaced guide')
  })
  it('rejects extra files and linked cache directories',async()=>{
    const f=fixture(),result=await f.cache.prepare([f.artifact],signal()),path=result.sources[0].source
    await chmod(path,0o700);await writeFile(join(path,'unapproved.py'),'unexpected script')
    await expect(f.cache.prepare([f.artifact],signal())).rejects.toThrow('changed')
    const alias=join(root,'alias');await symlink(join(root,'cache'),alias,process.platform==='win32'?'junction':'dir')
    await expect(new PostgresCatalogArtifacts(alias,f.backend).prepare([f.artifact],signal())).rejects.toThrow('changed')
  })
  it('rejects wrong content hashes, mismatched metadata, missing blobs and aborted preparation',async()=>{
    const f=fixture()
    await expect(f.cache.prepare([{...f.artifact,skill:{...f.artifact.skill,sha256:'b'.repeat(64)}}],signal())).rejects.toThrow()
    await expect(f.cache.prepare([{...f.artifact,name:'Different approval'}],signal())).rejects.toThrow()
    await expect(f.cache.prepare([{...f.artifact,blobRef:'catalog/'+'c'.repeat(64)+'.zip'}],signal())).rejects.toThrow()
    const abort=new AbortController();abort.abort();await expect(f.cache.prepare([f.artifact],abort.signal)).rejects.toThrow()
    expect(await f.cache.prepare([],signal())).toEqual({sources:[],prompt:''})
  })
  it('bounds aggregate package size before object reads and deduplicates concurrent publication',async()=>{
    const f=fixture()
    await expect(f.cache.prepare(Array(4).fill({...f.artifact,size:50*1024*1024}),signal())).rejects.toThrow('size budget')
    const results=await Promise.all([f.cache.prepare([f.artifact],signal()),f.cache.prepare([f.artifact],signal())])
    expect(results[0]).toEqual(results[1])
  })
})
