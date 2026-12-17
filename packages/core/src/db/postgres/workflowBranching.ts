import type {Edge,PipelineGraph} from '../../engine/graph.js'
import {edgeConditionIdentifiers,evaluateEdgeCondition,isConditionExpression} from '../../engine/conditions.js'

type Row=Record<string,any>
export function workflowEdgeMatchesOutcome(edge:Edge,outcome:'success'|'failure'|'timeout') {
  return edge.outcome==='always'||(edge.outcome??'success')===outcome
}
export function resolvedWorkflowNode(node:Row) {
  return node.state==='completed'||node.state==='skipped'||node.failure_routed===true
}
export function activeWorkflowEdge(graph:PipelineGraph,nodes:Map<string,Row>,edge:Edge){
  const source=nodes.get(edge.from)
  if(source?.failure_routed)return workflowEdgeMatchesOutcome(edge,source.failure_kind)
  return source?.state==='completed'&&workflowEdgeMatchesOutcome(edge,'success')&&
    (graph.stations.find(s=>s.id===edge.from)?.type!=='exclusive_gateway'||source.chosen_to===edge.to)
}
export function chooseWorkflowBranch(graph:PipelineGraph,nodes:Map<string,Row>,id:string){
  const visited=new Set<string>(),tasks:Record<string,unknown>=Object.create(null),inputs:string[]=[],routes=new Set<string>()
  const predecessors=(stationId:string)=>graph.edges.filter(e=>e.to===stationId&&activeWorkflowEdge(graph,nodes,e))
  const collect=(stationId:string)=>{
    const node=nodes.get(stationId)!,station=graph.stations.find(s=>s.id===stationId)!
    if(node.state!=='completed')return
    if(visited.has(stationId))return
    visited.add(stationId);inputs.push(node.id)
    if(station.type==='human_task'||station.type==='approval_task')tasks[stationId]=node.form_data??{}
    for(const edge of predecessors(stationId))collect(edge.from)
  }
  const nearestVisited=new Set<string>()
  const collectRoute=(stationId:string)=>{
    if(nearestVisited.has(stationId))return
    nearestVisited.add(stationId)
    const node=nodes.get(stationId)!,station=graph.stations.find(s=>s.id===stationId)!
    if(['human_task','approval_task','agent_task','wait_task'].includes(station.type!)){
      if(typeof node.form_data?.route==='string'&&node.form_data.route)routes.add(node.form_data.route)
      return
    }
    for(const edge of predecessors(stationId))collectRoute(edge.from)
  }
  for(const edge of predecessors(id)){collect(edge.from);collectRoute(edge.from)}
  const edges=graph.edges.filter(e=>e.from===id&&workflowEdgeMatchesOutcome(e,'success')),conditional=edges.filter(e=>!e.default&&Boolean(e.condition))
  const needsRoute=conditional.some(e=>!isConditionExpression(e.condition!)||edgeConditionIdentifiers(e.condition!).includes('route'))
  if(needsRoute&&routes.size>1)return {conflict:true as const}
  const context={route:[...routes][0]??'',variables:{...graph.variables,tasks}}
  const chosen=conditional.find(e=>evaluateEdgeCondition(e.condition!,context))??edges.find(e=>e.default||!e.condition)
  if(!chosen)return {conflict:true as const}
  return {conflict:false as const,to:chosen.to,inputs}
}
