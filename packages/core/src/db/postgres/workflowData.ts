import type {FormField,PipelineGraph,Station} from '../../engine/graph.js'
import {ExecutionStoreError} from './executions.js'
import {workflowEdgeMatchesOutcome} from './workflowBranching.js'

const invalid=(message:string):never=>{throw new ExecutionStoreError(422,message)}
const unsafe=(key:string)=>['__proto__','prototype','constructor'].includes(key)
export const manualWait=(s:Station)=>s.type==='wait_task'&&s.wait_policy?.mode==='manual'
export const humanStation=(s:Station)=>['human_task','approval_task'].includes(s.type!)||manualWait(s)

export function workflowVariables(value:unknown):Record<string,unknown>{
  let count=0
  const visit=(v:unknown,depth:number):unknown=>{
    if(depth>5||++count>256) return invalid('流程变量过于复杂。')
    if(v===null||typeof v==='boolean'||typeof v==='number'&&Number.isFinite(v))return v
    if(typeof v==='string'&&v.length<=2000&&!v.includes('\0'))return v
    if(Array.isArray(v))return v.map(x=>visit(x,depth+1))
    if(v&&typeof v==='object')return Object.fromEntries(Object.entries(v).map(([key,x])=>{
      if(unsafe(key)||key.length>64||key.includes('\0'))return invalid('流程变量键无效。')
      return [key,visit(x,depth+1)]
    }))
    return invalid('流程变量必须是有限的 JSON 值。')
  }
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.hasOwn(value,'tasks'))return invalid('初始变量必须是对象，tasks 保留给节点表单结果。')
  const result=visit(value,0) as Record<string,unknown>
  if(Buffer.byteLength(JSON.stringify(result))>8192)return invalid('初始变量最多 8 KB。')
  return result
}
export function workflowFormSchema(value:unknown):FormField[]{
  if(!Array.isArray(value)||value.length>20)return invalid('表单最多 20 个字段。')
  const keys=new Set<string>()
  return value.map(f=>{
    if(!f||typeof f!=='object'||Array.isArray(f)||Object.keys(f).some(k=>!['key','type','label','required','options'].includes(k)))return invalid('表单字段配置无效。')
    if(typeof f.key!=='string'||! /^[\p{L}_][\p{L}\p{N}_-]{0,63}$/u.test(f.key)||unsafe(f.key)||keys.has(f.key))return invalid('表单字段标识无效或重复。')
    keys.add(f.key)
    if(!['text','textarea','number','select'].includes(f.type??'text')||f.required!==undefined&&typeof f.required!=='boolean'||f.label!==undefined&&(typeof f.label!=='string'||f.label.length>200||f.label.includes('\0')))return invalid('表单字段类型或名称无效。')
    if(f.key==='route'&&f.type==='number')return invalid('route 字段必须是文本或选择类型。')
    if(f.type==='select'){
      if(!Array.isArray(f.options)||!f.options.length||f.options.length>32||f.options.some((v:unknown)=>typeof v!=='string'||!v.trim()||v.length>64||v.includes('\0'))||new Set(f.options).size!==f.options.length)return invalid('选择字段需要不重复的有效选项。')
    }else if(f.options!==undefined)return invalid('只有选择字段可以配置选项。')
    return {key:f.key,type:f.type??'text',...(f.label!==undefined?{label:f.label}:{}),...(f.required!==undefined?{required:f.required}:{}),...(f.options?{options:[...f.options]}:{})}
  })
}
export function workflowFormData(station:Station,input:unknown):Record<string,string|number>{
  const value=input??{}
  if(!value||typeof value!=='object'||Array.isArray(value)||Buffer.byteLength(JSON.stringify(value))>16384)return invalid('表单结果必须是最多 16 KB 的对象。')
  const schema=station.form_schema??[],data=value as Record<string,unknown>,result:Record<string,string|number>={}
  if(Object.keys(data).some(key=>unsafe(key)||!schema.some(f=>f.key===key)))return invalid('表单包含未声明的字段。')
  for(const f of schema){
    const raw=Object.hasOwn(data,f.key)?data[f.key]:undefined
    if(raw===undefined||raw===null||typeof raw==='string'&&!raw.trim()){
      if(f.required)return invalid('缺少必填字段：'+(f.label??f.key))
      continue
    }
    if(f.type==='number'){
      if(typeof raw!=='number'&&(typeof raw!=='string'||! /^-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(raw.trim())))return invalid('字段必须是完整的数字：'+f.key)
      const n=Number(raw);if(!Number.isFinite(n))return invalid('字段必须是有限数字：'+f.key);result[f.key]=n
    }else{
      if(typeof raw!=='string'||raw.length>2000||raw.includes('\0')||f.type==='select'&&!f.options!.includes(raw.trim()))return invalid('字段值无效：'+f.key)
      result[f.key]=raw.trim()
    }
    if(f.key==='route'&&(typeof result[f.key]!=='string'||String(result[f.key]).length>64))return invalid('route 必须是最多 64 字的文本。')
  }
  return result
}

/** Analyze reachable combinations within one iteration, including resolved XOR merges. */
export function validateWorkflowJoins(graph:PipelineGraph){
  type Choice=Record<string,string>
  const paths=new Map<string,Choice[]>(),types=new Map(graph.stations.map(s=>[s.id,s.type]))
  const outcomeSources=new Set(graph.edges.filter(e=>e.outcome&&e.outcome!=='success').map(e=>e.from))
  let count=0
  const compatible=(a:Choice,b:Choice)=>Object.keys(a).every(k=>!Object.hasOwn(b,k)||a[k]===b[k])
  const incoming=(id:string):Choice[]=>{
    if(paths.has(id))return paths.get(id)!
    const groups=graph.edges.filter(e=>e.to===id).map(e=>incoming(e.from).flatMap(p=>{
      if(types.get(e.from)==='exclusive_gateway')return [{...p,[e.from]:e.to}]
      if(!outcomeSources.has(e.from))return [p]
      return (['success','failure','timeout'] as const).filter(outcome=>workflowEdgeMatchesOutcome(e,outcome)).map(outcome=>({...p,[`outcome:${e.from}`]:outcome}))
    }))
    const bounded=(rows:Choice[])=>{count+=rows.length;if(count>4096)return invalid('分支组合过多，请拆分流程。');return rows}
    let result:Choice[]=[{}]
    if(types.get(id)==='exclusive_gateway'){
      for(let i=0;i<groups.length;i++)for(let j=i+1;j<groups.length;j++)
        if(groups[i].some(a=>groups[j].some(b=>compatible(a,b))))return invalid('并行分支必须使用并行汇合，不能通过排他网关丢弃到达。')
      result=bounded(groups.length?groups.flat():[{}])
    }else for(const group of groups){
      const next:Choice[]=[]
      for(const a of result)for(const b of group)if(compatible(a,b)){next.push({...a,...b});if(++count>4096)return invalid('分支组合过多，请拆分流程。')}
      if(!next.length)return invalid('互斥分支不能要求全部到达，请先使用排他汇合。')
      result=next
    }
    paths.set(id,result);return result
  }
  for(const s of graph.stations)incoming(s.id)
}
