import {randomUUID} from 'node:crypto'
import {crc32,inflateRaw} from 'node:zlib'
import {zipSync} from 'fflate'
import {parseDocument} from 'yaml'

export const catalogLimits={archive:50*1024*1024,file:50*1024*1024,total:200*1024*1024,entries:500,readme:96*1024} as const
export class CatalogArchiveError extends Error {
  constructor(readonly statusCode:413|422,message:string){super(message);this.name='CatalogArchiveError'}
}
const malformed=()=>new CatalogArchiveError(422,'技能包格式无效。请使用未加密的普通 ZIP 文件。')
const oversized=()=>new CatalogArchiveError(413,'技能包超出大小或文件数量限制。')
const decode=(bytes:Uint8Array)=>{try{return new TextDecoder('utf-8',{fatal:true}).decode(bytes)}catch{throw malformed()}}
export function catalogArchivePath(raw:string):string {
  // Identical names must remain identical on Linux, Windows and macOS. Never
  // normalize traversal or Windows streams into a seemingly harmless path.
  if(!raw||raw.length>1024||raw!==raw.normalize('NFC')||/[\\\x00-\x1f\x7f:<>"|?*]/.test(raw))throw malformed()
  const parts=raw.split('/')
  if(parts.some(p=>!p||p==='.'||p==='..'||Buffer.byteLength(p)>255||/[. ]$/.test(p)
    ||/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p)||p.toLowerCase()==='.synbeat-install.json'))throw malformed()
  return raw
}
function uniquePath(paths:Map<string,boolean>,raw:string,directory:boolean){
  const path=catalogArchivePath(raw),key=path.toLowerCase()
  if(paths.has(key))throw malformed()
  const parts=key.split('/')
  for(let i=1;i<parts.length;i++)if(paths.get(parts.slice(0,i).join('/'))===false)throw malformed()
  if(!directory&&[...paths.keys()].some(p=>p.startsWith(key+'/')))throw malformed()
  paths.set(key,directory);return path
}

interface ZipEntry {path:string;directory:boolean;method:number;crc:number;size:number;start:number;end:number;local:number;recordEnd:number}
/** Supported ZIP subset: stored/deflated, optional data descriptors, UTF-8 or
 * ASCII names. Header layout: PKWARE APPNOTE 6.3.10 sections 4.3.7/12/16.
 * https://pkware.cachefly.net/webdocs/casestudies/APPNOTE.TXT
 * Parse every header before inflating; native zlib additionally caps actual
 * output, even when a package lies about its uncompressed size. */
export async function readCatalogArchive(bytes:Buffer):Promise<Map<string,Buffer>> {
  if(bytes.length>catalogLimits.archive)throw oversized()
  if(bytes.length<22)throw malformed()
  let end=-1
  for(let i=bytes.length-22;i>=Math.max(0,bytes.length-65557);i--){
    if(bytes.readUInt32LE(i)===0x06054b50&&i+22+bytes.readUInt16LE(i+20)===bytes.length){end=i;break}
  }
  if(end<0||bytes.readUInt16LE(end+4)!==0||bytes.readUInt16LE(end+6)!==0)throw malformed()
  const count=bytes.readUInt16LE(end+10),centralSize=bytes.readUInt32LE(end+12),central=bytes.readUInt32LE(end+16)
  if(count>catalogLimits.entries)throw oversized()
  if(!count||count!==bytes.readUInt16LE(end+8)||central+centralSize!==end)throw malformed()
  const entries:ZipEntry[]=[],paths=new Map<string,boolean>();let cursor=central,total=0
  for(let i=0;i<count;i++){
    if(cursor+46>end||bytes.readUInt32LE(cursor)!==0x02014b50)throw malformed()
    const flags=bytes.readUInt16LE(cursor+8),method=bytes.readUInt16LE(cursor+10),crc=bytes.readUInt32LE(cursor+16),compressed=bytes.readUInt32LE(cursor+20),
      size=bytes.readUInt32LE(cursor+24),nameLength=bytes.readUInt16LE(cursor+28),extraLength=bytes.readUInt16LE(cursor+30),commentLength=bytes.readUInt16LE(cursor+32),
      attributes=bytes.readUInt32LE(cursor+38),local=bytes.readUInt32LE(cursor+42),next=cursor+46+nameLength+extraLength+commentLength
    if(next>end||bytes.readUInt16LE(cursor+34)!==0||(flags&~0x080e)!==0||![0,8].includes(method)||!nameLength)throw malformed()
    if(size>catalogLimits.file||(total+=size)>catalogLimits.total)throw oversized()
    const nameBytes=bytes.subarray(cursor+46,cursor+46+nameLength)
    if(!(flags&0x800)&&nameBytes.some(b=>b>127))throw malformed()
    const name=decode(nameBytes),directory=name.endsWith('/'),mode=(attributes>>>16)&0xf000
    if(mode&&mode!==(directory?0x4000:0x8000)||directory&&(size!==0||compressed!==0))throw malformed()
    const path=uniquePath(paths,directory?name.slice(0,-1):name,directory)
    if(local+30>central||bytes.readUInt32LE(local)!==0x04034b50||bytes.readUInt16LE(local+6)!==flags||bytes.readUInt16LE(local+8)!==method)throw malformed()
    const localNameLength=bytes.readUInt16LE(local+26),localExtraLength=bytes.readUInt16LE(local+28),start=local+30+localNameLength+localExtraLength,finish=start+compressed
    if(localNameLength!==nameLength||start>central||finish>central||!bytes.subarray(local+30,local+30+localNameLength).equals(nameBytes))throw malformed()
    let recordEnd=finish
    if(flags&8){
      if(recordEnd+12>central)throw malformed()
      if(bytes.readUInt32LE(recordEnd)===0x08074b50)recordEnd+=4
      if(recordEnd+12>central||bytes.readUInt32LE(recordEnd)!==crc||bytes.readUInt32LE(recordEnd+4)!==compressed||bytes.readUInt32LE(recordEnd+8)!==size)throw malformed()
      recordEnd+=12
    }else if(bytes.readUInt32LE(local+14)!==crc||bytes.readUInt32LE(local+18)!==compressed||bytes.readUInt32LE(local+22)!==size)throw malformed()
    // ZIP64/alternate filename records are unnecessary for these bounded files;
    // reject instead of interpreting the same archive differently elsewhere.
    for(const [from,to] of [[cursor+46+nameLength,cursor+46+nameLength+extraLength],[local+30+localNameLength,start]]){
      let p=from
      while(p<to){if(p+4>to)throw malformed();const tag=bytes.readUInt16LE(p),length=bytes.readUInt16LE(p+2);p+=4+length;if(p>to||tag===1||tag===0x7075)throw malformed()}
    }
    entries.push({path,directory,method,crc,size,start,end:finish,local,recordEnd});cursor=next
  }
  if(cursor!==end)throw malformed()
  let expected=0
  for(const entry of [...entries].sort((a,b)=>a.local-b.local)){if(entry.local!==expected)throw malformed();expected=entry.recordEnd}
  if(expected!==central)throw malformed()
  const files=new Map<string,Buffer>()
  for(const entry of entries){
    if(entry.directory)continue
    const compressed=bytes.subarray(entry.start,entry.end)
    let content:Buffer
    if(entry.method===0)content=Buffer.from(compressed)
    else content=await new Promise<Buffer>((resolve,reject)=>inflateRaw(compressed,{maxOutputLength:Math.max(1,entry.size)},(error,result)=>error?reject(malformed()):resolve(result)))
    if(content.length!==entry.size||crc32(content)!==entry.crc)throw malformed()
    files.set(entry.path,content)
  }
  return unwrapCatalogFiles(files)
}

function unwrapCatalogFiles(files:Map<string,Buffer>){
  if(!files.size)throw malformed()
  while(!files.has('SKILL.md')){
    const roots=new Set([...files.keys()].map(path=>path.split('/')[0]))
    if(roots.size!==1||![...files.keys()].every(path=>path.includes('/')))break
    files=new Map([...files].map(([path,data])=>[path.slice(path.indexOf('/')+1),data]))
  }
  if(!files.has('SKILL.md'))throw new CatalogArchiveError(422,'技能包需要包含 SKILL.md。')
  return files
}

export async function readCatalogFolder(paths:unknown,files:File[]):Promise<Map<string,Buffer>> {
  if(!Array.isArray(paths)||!paths.length||paths.length!==files.length)throw malformed()
  if(files.length>catalogLimits.entries)throw oversized()
  const seen=new Map<string,boolean>(),entries=new Map<string,Buffer>();let total=0
  for(let i=0;i<files.length;i++){
    const row=paths[i],file=files[i]
    if(!row||typeof row!=='object'||typeof row.path!=='string'||!(file instanceof File))throw malformed()
    if(file.size>catalogLimits.file||(total+=file.size)>catalogLimits.archive)throw oversized()
    const path=uniquePath(seen,row.path,false);entries.set(path,Buffer.from(await file.arrayBuffer()))
  }
  return unwrapCatalogFiles(entries)
}
/** Store folder input without synchronous compression work on the HTTP thread. */
export function packCatalogFolder(files:Map<string,Buffer>):Buffer {
  const data=Buffer.from(zipSync(Object.fromEntries(files),{level:0}))
  if(data.length>catalogLimits.archive)throw oversized();return data
}

export function catalogSkillCard(files:Map<string,Buffer>){
  const bytes=files.get('SKILL.md')
  if(!bytes||bytes.length>catalogLimits.readme)throw new CatalogArchiveError(422,'SKILL.md 不存在或超过 96 KiB。')
  const readme=decode(bytes).replace(/\r\n/g,'\n'),match=readme.match(/^---\n([\s\S]*?)\n---(?:\n|$)/)
  if(!match)throw new CatalogArchiveError(422,'SKILL.md 需要包含技能名称和说明的头部信息。')
  let fields:Record<string,unknown>
  try{
    const document=parseDocument(match[1],{schema:'failsafe',uniqueKeys:true})
    if(document.errors.length||document.warnings.length)throw malformed()
    fields=document.toJS({maxAliasCount:0})
    if(!fields||typeof fields!=='object'||Array.isArray(fields))throw malformed()
  }catch{throw new CatalogArchiveError(422,'技能头部 YAML 无效，不允许重复字段、自定义标签或引用。')}
  const scalar=(key:string,fallback='')=>{const value=fields[key]??fallback;if(typeof value!=='string')throw malformed();return value}
  const id=scalar('id',randomUUID()),version=scalar('version','1.0.0'),name=scalar('name'),description=scalar('description')
  if(!name.trim()||name.length>200||!description.trim()||description.length>8000||!id.trim()||!version.trim()||id.length>200||version.length>128||/[\x00-\x1f]/.test(id+version))throw new CatalogArchiveError(422,'技能名称、说明、ID 或版本无效。')
  const array=(key:string):unknown[]=>{
    let value=fields[key]??[]
    if(typeof value==='string'){const raw=value;try{value=JSON.parse(raw)}catch{value=raw.split(',').map(s=>s.trim()).filter(Boolean)}}
    if(!Array.isArray(value))throw malformed();return value
  }
  const strings=(key:string)=>array(key).map(v=>{if(typeof v!=='string'||!v.trim())throw malformed();return v.trim()})
  const capabilities=strings('capabilities'),tags=strings('tags')
  const dependencies=array('dependencies').map(v=>{
    if(typeof v==='string')return {id:v.trim()}
    if(!v||typeof v!=='object'||Array.isArray(v))throw malformed()
    const d=v as Record<string,unknown>,id=d.id??d.item_id,version=d.version??d.version_constraint
    if(typeof id!=='string'||version!==undefined&&typeof version!=='string')throw malformed()
    return {id:id.trim(),...(version!==undefined?{version:version.trim()}:{})}
  })
  if(capabilities.length>128||capabilities.some(c=>c.length>200)||dependencies.length>32||dependencies.some(d=>!d.id||d.id.length>200||d.id===id||d.version!==undefined&&(!d.version||d.version.length>128))
    ||new Set(dependencies.map(d=>d.id)).size!==dependencies.length)throw malformed()
  if(tags.length>128||tags.some(v=>v.length>200))throw malformed()
  return {id,version,name,description,capabilities,dependencies,metadata:{readme,tags}}
}
