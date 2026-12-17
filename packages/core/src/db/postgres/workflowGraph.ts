import {validateGraph,type PipelineGraph} from '../../engine/graph.js'
import {ExecutionStoreError} from './executions.js'
import {humanStation,validateWorkflowJoins,workflowFormSchema,workflowVariables} from './workflowData.js'
import {edgeConditionIdentifiers} from '../../engine/conditions.js'
import {workflowLoops} from './workflowLoops.js'
import {workingCopyPaths} from './workingCopies.js'
import {workflowExecutionPolicy} from './workflowExecutionPolicy.js'
import {workflowEdgeMatchesOutcome} from './workflowBranching.js'

export interface WorkflowRoster {requester:string;agents:{id:string;name:string}[];humans:{id:number;username:string;epoch:number}[]}
const invalid=(message:string):never=>{throw new ExecutionStoreError(422,message)}
/** Bounded Team flows. Conditions are parsed expressions, never executable code. */
export function validateWorkflowGraph(value:unknown,roster:WorkflowRoster):PipelineGraph {
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(k=>!['stations','edges','variables','loop_policy'].includes(k)))return invalid('流程只能包含节点、连线、初始变量和循环上限。')
  const raw=value as PipelineGraph
  if(raw.loop_policy!==undefined&&(!raw.loop_policy||typeof raw.loop_policy!=='object'||Array.isArray(raw.loop_policy)||Object.keys(raw.loop_policy).some(k=>k!=='max_rounds')||
    !Number.isInteger(raw.loop_policy.max_rounds)||raw.loop_policy.max_rounds<1||raw.loop_policy.max_rounds>100))return invalid('循环上限必须是 1–100 的整数。')
  if(!Array.isArray(raw.stations)||raw.stations.length>24||!Array.isArray(raw.edges)||raw.edges.length>48)return invalid('流程最多包含 24 个节点、48 条连线。')
  const graph:PipelineGraph={stations:raw.stations.map(s=>{
    if(!s||!['start','end','agent_task','human_task','approval_task','parallel_gateway','exclusive_gateway','wait_task'].includes(String(s.type)))return invalid('不支持此节点类型。')
    if(Object.keys(s).some(k=>!['id','name','type','hint','actor_agent','actor_user','layout','wait_policy','form_schema','approval_policy','execution_policy','working_files'].includes(k)))return invalid('节点包含不支持的执行配置。')
    if(typeof s.id!=='string'||!/^[a-zA-Z0-9_-]{1,80}$/.test(s.id)||['__proto__','prototype','constructor'].includes(s.id)||typeof s.name!=='string'||!s.name.trim()||s.name.length>160||s.name.includes('\0'))return invalid('节点标识或名称无效。')
    const task=['agent_task','human_task','approval_task','wait_task'].includes(s.type!)
    if(task&&(typeof s.hint!=='string'||!s.hint.trim()||s.hint.length>4000||s.hint.includes('\0')))return invalid('工作节点需要任务说明，最多 4000 字。')
    if(s.type==='agent_task'&&!roster.agents.some(a=>a.id===s.actor_agent))return invalid('负责的智能体必须是本群成员。')
    if(s.type==='wait_task'){
      const p=s.wait_policy
      if(!p||typeof p!=='object'||Array.isArray(p)||!['manual','timer'].includes(p.mode)||Object.keys(p).some(k=>!['mode','delay_seconds'].includes(k))||
        p.mode==='timer'&&(!Number.isInteger(p.delay_seconds)||p.delay_seconds!<1||p.delay_seconds!>604800)||p.mode==='manual'&&p.delay_seconds!==undefined)return invalid('等待节点需要人工唤醒或 1–604800 秒的定时规则。')
      if(s.actor_agent||p.mode==='timer'&&s.actor_user)return invalid('定时等待由系统唤醒，不能指定执行者。')
    }else if(s.wait_policy!==undefined)return invalid('只有等待节点可以设置等待规则。')
    if(humanStation(s)&&!roster.humans.some(h=>h.username===s.actor_user))return invalid('人工负责人必须是本群可参与工作的成员。')
    if(s.approval_policy!==undefined){
      const p=s.approval_policy
      if(s.type!=='approval_task'||!p||typeof p!=='object'||Array.isArray(p)||Object.keys(p).some(k=>!['mode','approvers'].includes(k))||
        !['any','all'].includes(p.mode)||!Array.isArray(p.approvers)||p.approvers.length<1||p.approvers.length>16||
        p.approvers.some(name=>typeof name!=='string'||!roster.humans.some(h=>h.username===name))||new Set(p.approvers).size!==p.approvers.length||!p.approvers.includes(s.actor_user!))return invalid('验收策略需要任一人或全员通过，1–16 位本群可参与工作的成员，且包含主审。')
    }
    if(s.form_schema!==undefined&&!['human_task','approval_task'].includes(s.type!))return invalid('只有人工任务和验收节点支持表单。')
    const layout=s.layout as {x?:unknown;y?:unknown}|undefined
    const executionPolicy=workflowExecutionPolicy(s)
    return {id:s.id,name:s.name.trim(),type:s.type,...(task?{hint:s.hint}:{}),
      ...(s.type==='agent_task'?{actor_agent:s.actor_agent,actor_user:roster.requester}:humanStation(s)?{actor_user:s.actor_user}:{}),
      ...(s.wait_policy?{wait_policy:{...s.wait_policy}}:{}),...(s.form_schema!==undefined?{form_schema:workflowFormSchema(s.form_schema)}:{}),
      ...(s.approval_policy?{approval_policy:{mode:s.approval_policy.mode,approvers:[...s.approval_policy.approvers]}}:{}),
      ...(executionPolicy?{execution_policy:executionPolicy}:{}),
      ...(s.working_files!==undefined?{working_files:s.type==='agent_task'?workingCopyPaths(s.working_files):invalid('Working files require an agent task.')}:{}),
      ...(layout&&typeof layout.x==='number'&&typeof layout.y==='number'&&Number.isFinite(layout.x)&&Number.isFinite(layout.y)?{layout:{x:layout.x,y:layout.y}}:{})}
  }),edges:raw.edges.map(e=>{
    if(!e||Object.keys(e).some(k=>!['from','to','condition','default','outcome'].includes(k))||typeof e.from!=='string'||typeof e.to!=='string'||
      e.condition!==undefined&&(typeof e.condition!=='string'||e.condition.length>500||e.condition.includes('\0'))||e.default!==undefined&&typeof e.default!=='boolean'||
      e.outcome!==undefined&&!['success','failure','timeout','always'].includes(e.outcome))return invalid('连线配置无效。')
    if(e.outcome&&e.outcome!=='success'&&(!['agent_task','human_task'].includes(String(raw.stations.find(s=>s.id===e.from)?.type))||e.condition||e.default))
      return invalid('失败、超时和始终执行的出口需来自智能体或人工任务，且不附加网关条件。')
    return {from:e.from,to:e.to,...(e.condition!==undefined?{condition:e.condition}:{}),...(e.default!==undefined?{default:e.default}:{}),...(e.outcome?{outcome:e.outcome}:{})}
  }),...(raw.variables!==undefined?{variables:workflowVariables(raw.variables)}:{}),...(raw.loop_policy?{loop_policy:{max_rounds:raw.loop_policy.max_rounds}}:{})}
  if(new Set(graph.edges.map(e=>e.from+'\0'+e.to)).size!==graph.edges.length)return invalid('同一对节点之间只能有一条连线。')
  try{validateGraph(graph,{validateJoins:graph=>validateWorkflowJoins(workflowLoops(graph).forward)})}catch(error){return invalid(error instanceof Error?error.message:'流程无效。')}
  const {forward}=workflowLoops(graph)
  for(const edge of graph.edges)for(const identifier of edgeConditionIdentifiers(edge.condition??'')){
    if(identifier==='route')continue
    const parts=identifier.split('.')
    if(parts[0]!=='variables')return invalid('条件变量请使用 variables.<名称> 或 variables.tasks.<节点>.<字段>。')
    if(parts[1]==='tasks'){
      const source=graph.stations.find(s=>s.id===parts[2])
      if(parts.length!==4||!source?.form_schema?.some(f=>f.key===parts[3]))return invalid('条件引用了未声明的节点表单字段。')
      const ancestors=new Set<string>(),visitSource=(id:string)=>{for(const e of forward.edges.filter(e=>e.to===id))if(!ancestors.has(e.from)){ancestors.add(e.from);visitSource(e.from)}}
      visitSource(edge.from);if(!ancestors.has(source.id))return invalid('条件只能引用上游节点的表单。')
    }else{
      let v:unknown=graph.variables
      for(const part of parts.slice(1)){
        if(['__proto__','prototype','constructor'].includes(part)||!v||typeof v!=='object'||!Object.hasOwn(v,part))return invalid('条件引用了未声明的初始变量。')
        v=(v as Record<string,unknown>)[part]
      }
      if(parts.length<2||typeof v==='object'&&v!==null)return invalid('条件只能比较标量变量。')
    }
  }
  const types=new Map(graph.stations.map(s=>[s.id,s.type]))
  for(const s of graph.stations.filter(s=>s.type==='approval_task')){
    const incoming=graph.edges.filter(e=>e.to===s.id)
    if(incoming.length!==1||!workflowEdgeMatchesOutcome(incoming[0],'success')||incoming[0].outcome==='always'||
      !['agent_task','human_task'].includes(String(types.get(incoming[0].from)))||graph.edges.filter(e=>e.from===incoming[0].from&&workflowEdgeMatchesOutcome(e,'success')).length!==1)
      return invalid('验收前必须安排一个独立的成果汇总节点。')
  }
  if(graph.edges.some(e=>types.get(e.to)==='end'&&!['human_task','approval_task'].includes(String(types.get(e.from)))))return invalid('流程结束前必须经过人工任务或验收节点。')
  return graph
}
