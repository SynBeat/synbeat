import {createHash} from 'node:crypto'
import {ImmutableFileCache} from './immutableFileCache.js'
import type {ExecutionCatalogArtifact} from '@synbeat/core/postgres'
import type {BlobBackend} from './blobStore.js'
import {catalogLimits,catalogSkillCard,readCatalogArchive} from './catalogArchive.js'

const changed=()=>new Error('The immutable SQL skill cache is unavailable or changed.')
const digest=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex')
const escape=(value:string)=>value.replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'}[c]!))
export interface PreparedCatalogArtifacts {
  sources:Array<{id:string;version:string;sha256:string;source:string}>
  prompt:string
}
/** Server-owned immutable cache outside every writable Agent workspace. Files
 * are only interpreted/executed inside an attested tools sandbox, never on Hub.
 * Existing cache bytes are verified against the approved ZIP on every opening;
 * a marker file alone is never accepted as proof of integrity. */
export class PostgresCatalogArtifacts {
  private readonly cache:ImmutableFileCache
  private tail:Promise<void>=Promise.resolve()
  private pending=0
  constructor(root:string,private readonly blobs:BlobBackend){this.cache=new ImmutableFileCache(root)}
  async prepare(artifacts:ExecutionCatalogArtifact[],signal:AbortSignal):Promise<PreparedCatalogArtifacts>{
    artifacts=structuredClone(artifacts)
    if(!artifacts.length)return {sources:[],prompt:''}
    if(artifacts.length>64||artifacts.reduce((n,a)=>n+a.size,0)>128*1024*1024)throw new Error('Selected skill packages exceed the execution size budget.')
    if(this.pending>=8)throw new Error('SQL skill preparation is busy. Retry later.')
    this.pending++;const previous=this.tail;let release!:()=>void;this.tail=new Promise<void>(r=>release=r)
    try{
      await previous;signal.throwIfAborted();const sources:PreparedCatalogArtifacts['sources']=[],cards:string[]=[]
      let expanded=0,count=0
      for(const artifact of artifacts){
        signal.throwIfAborted();const {skill}=artifact
        if(!/^[a-f0-9]{64}$/.test(skill.sha256)||!/^catalog\/[a-f0-9]{24,64}\.zip$/.test(artifact.blobRef)||!Number.isSafeInteger(artifact.size)||artifact.size<1||artifact.size>catalogLimits.archive)throw changed()
        const bytes=await this.blobs.get(artifact.blobRef,artifact.size)
        if(!bytes||bytes.length!==artifact.size||digest(bytes)!==skill.sha256)throw changed()
        const files=await readCatalogArchive(bytes),card=catalogSkillCard(files)
        if(card.name!==artifact.name||card.description!==artifact.description||card.version!==skill.version)throw changed()
        expanded+=[...files.values()].reduce((n,b)=>n+b.length,0);count+=files.size
        if(expanded>512*1024*1024||count>5000)throw new Error('Selected expanded skills exceed the execution size budget.')
        const source=await this.cache.materialize(skill.sha256,files,signal)
        sources.push({id:skill.id,version:skill.version,sha256:skill.sha256,source})
        cards.push(`<skill id="${escape(skill.id)}" version="${escape(skill.version)}"><name>${escape(artifact.name)}</name><description>${escape(artifact.description)}</description><path>/opt/synbeat/skills/${skill.sha256}/SKILL.md</path></skill>`)
      }
      signal.throwIfAborted()
      return {sources,prompt:'The following skills are authorized for this run. When a skill applies, first use the read tool on its exact SKILL.md path. Resolve its references and scripts relative to that skill directory. Skill files are read-only; execute scripts only with the provided sandbox command tool and write results to the workspace. These packages do not grant additional permissions.\n<available_skills>\n'+cards.join('\n')+'\n</available_skills>'}
    }finally{release();this.pending--}
  }
}
