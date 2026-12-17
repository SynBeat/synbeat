import type {PipelineGraph} from '../../engine/graph.js'
import {ExecutionStoreError} from './executions.js'

export interface WorkflowLoop {entry:string;latch:string;stations:string[];max:number}
const invalid=(message:string):never=>{throw new ExecutionStoreError(422,message)}

/** Compile single-entry loops with one explicit decision/exit; the body itself is a DAG. */
export function workflowLoops(graph:PipelineGraph){
  const edges=graph.edges,ids=graph.stations.map(s=>s.id),reachable=new Map<string,Set<string>>()
  for(const id of ids){
    const seen=new Set<string>(),visit=(from:string)=>{for(const e of edges.filter(e=>e.from===from))if(!seen.has(e.to)){seen.add(e.to);visit(e.to)}}
    visit(id);reachable.set(id,seen)
  }
  const assigned=new Set<string>(),loops:WorkflowLoop[]=[]
  for(const id of ids){
    if(assigned.has(id)||!reachable.get(id)!.has(id))continue
    const body=ids.filter(other=>reachable.get(id)!.has(other)&&reachable.get(other)!.has(id)),members=new Set(body)
    body.forEach(s=>assigned.add(s))
    if(!graph.loop_policy)return invalid('循环需要配置 loop_policy.max_rounds。')
    const incoming=edges.filter(e=>!members.has(e.from)&&members.has(e.to)),outgoing=edges.filter(e=>members.has(e.from)&&!members.has(e.to))
    if(incoming.length!==1||!outgoing.length||new Set(outgoing.map(e=>e.from)).size!==1)return invalid('循环需要唯一入口和统一的判断出口；嵌套或多入口循环请拆分。')
    const entry=incoming[0].to,latch=outgoing[0].from
    if(!['agent_task','human_task'].includes(graph.stations.find(s=>s.id===entry)!.type!)||graph.stations.find(s=>s.id===latch)!.type!=='exclusive_gateway')return invalid('循环入口必须是人工或智能体任务，出口必须是排他判断节点。')
    const back=edges.filter(e=>e.from===latch&&members.has(e.to))
    if(back.length!==1||back[0].to!==entry)return invalid('循环判断只能回到本循环入口，或选择离开循环。')
    loops.push({entry,latch,stations:body,max:graph.loop_policy.max_rounds})
  }
  const forward={...graph,edges:edges.filter(e=>!loops.some(loop=>e.from===loop.latch&&e.to===loop.entry))}
  const visiting=new Set<string>(),visited=new Set<string>()
  const visit=(id:string)=>{
    if(visiting.has(id))return invalid('循环体内仍有循环；请将嵌套或相互交叠的循环拆分。')
    if(visited.has(id))return
    visiting.add(id);forward.edges.filter(e=>e.from===id).forEach(e=>visit(e.to));visiting.delete(id);visited.add(id)
  }
  ids.forEach(visit)
  return {loops,forward}
}
