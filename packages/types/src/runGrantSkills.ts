import type {RunGrantSkill,RunGrantMcp} from './index.js'

export function parseRunGrantMcps(value:unknown):RunGrantMcp[]{
  if(!Array.isArray(value)||value.length>64)throw new Error('Invalid MCP authorization.')
  const refs=parseRunGrantSkills(value.map(v=>({id:v?.id,version:v?.version,sha256:v?.sha256,...(v?.authority?{authority:v.authority}:{})})))
  return value.map((v,i)=>{
    if(!v||Object.keys(v).some(k=>!['id','version','sha256','authority','name','url','transport'].includes(k))
      ||typeof v.name!=='string'||!v.name.trim()||v.name.length>200||/[\u0000-\u001f\u007f]/.test(v.name)
      ||!['http','sse'].includes(v.transport)||typeof v.url!=='string'||v.url.length>4096)throw new Error('Invalid MCP authorization.')
    const url=new URL(v.url)
    if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.hash||url.search||url.href!==v.url)throw new Error('Invalid MCP endpoint.')
    return {...refs[i],name:v.name,transport:v.transport,url:v.url}
  })
}

/** Strict shared wire shape; no filesystem paths or hidden authority fields. */
export function parseRunGrantSkills(value:unknown):RunGrantSkill[] {
  const invalid=()=>new Error('Invalid skill authorization.')
  if(!Array.isArray(value)||value.length>64)throw invalid()
  const ids=new Set<string>(),text=(v:unknown,max:number):v is string=>typeof v==='string'&&!!v.trim()&&v.length<=max&&!/[\u0000-\u001f\u007f]/.test(v)
  return value.map(v=>{
    if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).some(k=>!['id','version','sha256','authority'].includes(k))
      ||!text(v.id,200)||!text(v.version,128)||typeof v.sha256!=='string'||!/^[a-f0-9]{64}$/.test(v.sha256)||ids.has(v.id))throw invalid()
    ids.add(v.id);const skill:RunGrantSkill={id:v.id,version:v.version,sha256:v.sha256}
    if(v.authority!==undefined){
      const a=v.authority
      if(!a||typeof a!=='object'||Array.isArray(a)||Object.keys(a).length!==5||Object.keys(a).some(k=>!['versionId','reviewRevision','catalogEpoch','grantId','source'].includes(k))
        ||!text(a.versionId,200)||typeof a.grantId!=='string'||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(a.grantId)
        ||![a.reviewRevision,a.catalogEpoch].every(n=>Number.isInteger(n)&&n>0&&n<2147483647)
        ||!['workspace_pool','agent_binding','agent_portable','room_selection'].includes(a.source))throw invalid()
      skill.authority={versionId:a.versionId,reviewRevision:a.reviewRevision,catalogEpoch:a.catalogEpoch,grantId:a.grantId,source:a.source}
    }
    return skill
  })
}
