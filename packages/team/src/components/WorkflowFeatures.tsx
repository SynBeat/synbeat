import { useMessages } from '../messages.i18n'
import { displayTime } from '../displayTime'
import { Checkbox } from './ui/checkbox'
import { useMemo, useState, useCallback } from 'react'
import dagre from '@dagrejs/dagre'
import { Background, BackgroundVariant, Controls, Handle, MarkerType, MiniMap, Position, ReactFlow, ReactFlowProvider, addEdge, useEdgesState, useNodesState, type Connection, type Edge, type Node, type NodeProps } from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import { LayoutGrid, Bot, BadgeCheck, Clock3, Users, Circle, Flag, GitFork, Shuffle, X, Plus, Trash2, Workflow, Check, ArrowRight, User, Play, Save, Wand2 } from 'lucide-react'
import type { Subject } from '../App'
import type { RunDetail, RuntimeState, PipelineEdge, PipelineGraph, PipelineStation, PipelineStationType } from '../api'
import { cn } from '@/lib/utils'
import { Button } from './ui/button'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from './ui/dialog'
import { Input } from './ui/input'
import { Label } from './ui/label'
import { NativeSelect } from './ui/native-select'
import { Textarea } from './ui/textarea'
type TeamFlowState = 'done' | 'running' | 'waiting' | 'failed' | 'queued' | 'cancelled' | 'skipped'
type TeamFlowData = Record<string, unknown> & {
  station: RunDetail['snapshot']['stations'][number]
  state: TeamFlowState
  task: RunDetail['tasks'][number] | null
  actor: string
}

function getFlowStateLabel(tr: ReturnType<typeof useMessages>): Record<TeamFlowState, string> {
  return { done: tr('workCompleted'), running: tr('workRunning'), waiting: tr('workspaceWaiting'), failed: tr('workspaceError'), queued: tr('workNotStarted'), cancelled: tr('workCanceled'), skipped: tr('workSkipped') }
}
const taskRoundLabel = (tr: ReturnType<typeof useMessages>, task:RunDetail['tasks'][number]) => task.loop_entry
  ? tr('taskRoundLabel', { iteration: task.iteration ?? 1, attempt: task.attempt ?? 1 })
  : tr('workRound', { round: task.round })

function FlowHandles() {
  return <><Handle type="target" position={Position.Top} /><Handle type="source" position={Position.Bottom} /></>
}

function TeamTaskNode({ data }: NodeProps) {
  const tr = useMessages()
  const flowStateLabel = getFlowStateLabel(tr)
  const item = data as TeamFlowData
  const type = item.station.type || 'human_task'
  const icon = type === 'agent_task' ? <Bot /> : type === 'approval_task' ? <BadgeCheck /> : type === 'wait_task' ? <Clock3 /> : <Users />
  const kind = type === 'agent_task' ? tr('workspaceAgentTask') : type === 'approval_task' ? tr('workspaceApprovalStep') : type === 'wait_task' ? tr('workspaceWaitStep') : tr('workspaceManualTask')
  return <><FlowHandles /><div className={`rich-flow-node rich-flow-${item.state}`}><div className="rich-flow-node-head"><span className={`rich-flow-kind kind-${type}`}>{icon}</span><span>{kind}</span><em>{flowStateLabel[item.state]}</em></div><strong>{item.station.name}</strong><p>{item.station.hint || item.task?.message || tr('workspaceWaitingForTheWorkflowToReachThis')}</p><div className="rich-flow-node-foot"><span>{item.actor}</span>{item.task && <b>{taskRoundLabel(tr, item.task)}</b>}</div></div></>
}

function TeamTerminalNode({ data }: NodeProps) {
  const tr = useMessages()
  const flowStateLabel = getFlowStateLabel(tr)
  const item = data as TeamFlowData
  const start = item.station.type === 'start'
  return <><FlowHandles /><div className={`rich-flow-terminal rich-flow-${item.state}`}>{start ? <Circle /> : <Flag />}<strong>{item.station.name || (start ? tr('workspaceStart') : tr('workspaceEnd'))}</strong><span>{flowStateLabel[item.state]}</span></div></>
}

function TeamGatewayNode({ data }: NodeProps) {
  const tr = useMessages()
  const item = data as TeamFlowData
  const parallel = item.station.type === 'parallel_gateway'
  return <><FlowHandles /><div className={`rich-flow-gateway rich-flow-${item.state}`}><div>{parallel ? <GitFork /> : <Shuffle />}</div><strong>{item.station.name || (parallel ? tr('workspaceParallelGateway') : tr('workspaceConditionalGateway'))}</strong><span>{parallel ? tr('workspaceParallel') : tr('workspaceBranch')}</span></div></>
}

const teamFlowNodeTypes = { human_task: TeamTaskNode, agent_task: TeamTaskNode, approval_task: TeamTaskNode, wait_task: TeamTaskNode, start: TeamTerminalNode, end: TeamTerminalNode, parallel_gateway: TeamGatewayNode, exclusive_gateway: TeamGatewayNode }

export function TeamFlowModal({ run, runtime, agents, onClose }: { run: RunDetail; runtime: RuntimeState | null; agents: Subject[]; onClose: () => void }) {
  const tr = useMessages()
  const flowStateLabel = getFlowStateLabel(tr)
  const [selectedId, setSelectedId] = useState('')
  const { nodes, edges, counts } = useMemo(() => {
    const graph = new dagre.graphlib.Graph().setDefaultEdgeLabel(() => ({}))
    graph.setGraph({ rankdir: 'TB', ranksep: 78, nodesep: 54, marginx: 45, marginy: 42 })
    const runtimeByStation = new Map((runtime?.nodes || []).map((node) => [node.station_id, node]))
    const latestTasks = new Map<string, RunDetail['tasks'][number]>()
    for (const task of run.tasks) if (!latestTasks.get(task.station_id) || task.round >= latestTasks.get(task.station_id)!.round) latestTasks.set(task.station_id, task)
    const nodeState = (stationId: string, type = ''): TeamFlowState => {
      if (run.status === 'cancelled') return 'cancelled'
      if (type === 'start') return run.tasks.length ? 'done' : 'running'
      const runtimeState = runtimeByStation.get(stationId)?.state
      const taskState = latestTasks.get(stationId)?.status
      if (type === 'end'&&(!runtimeState||runtimeState==='idle')&&!taskState) return run.status === 'done' ? 'done' : 'queued'
      const state = runtimeState && runtimeState !== 'idle' ? runtimeState : taskState || 'queued'
      if (state === 'skipped') return 'skipped'
      if (['completed', 'acknowledged'].includes(state)) return 'done'
      if (['active', 'running', 'claimed'].includes(state)) return 'running'
      if (['waiting', 'ready', 'submitted', 'review', 'pending', 'retry_wait'].includes(state)) return 'waiting'
      if (['failed', 'timed_out', 'rejected'].includes(state)) return 'failed'
      return 'queued'
    }
    const flowNodes: Node<TeamFlowData>[] = run.snapshot.stations.map((station) => {
      const type = station.type || 'human_task'
      const gateway = ['parallel_gateway', 'exclusive_gateway'].includes(type)
      const terminal = ['start', 'end'].includes(type)
      const width = gateway ? 136 : terminal ? 176 : 244
      const height = gateway ? 122 : terminal ? 58 : 146
      graph.setNode(station.id, { width, height })
      const task = latestTasks.get(station.id) || null
      const actor = station.actor_agent ? agents.find(person => person.agent?.id === station.actor_agent)?.name || tr('workspaceUnavailableAgent') : station.actor_user || (type === 'start' ? tr('workspaceStartedBySystem') : type === 'end' ? tr('workspaceWorkflowCompletion') : type === 'wait_task'&&station.wait_policy?.mode==='timer' ? tr('workspaceSystemTimer') : tr('workspaceUnassigned'))
      return { id: station.id, type, position: { x: 0, y: 0 }, data: { station, state: nodeState(station.id, type), task, actor }, style: { width, height } }
    })
    const snapshotEdges = run.snapshot.edges || []
    for (const edge of snapshotEdges) graph.setEdge(edge.from, edge.to)
    dagre.layout(graph)
    for (const node of flowNodes) {
      const position = graph.node(node.id)
      node.position = { x: position.x - Number(node.style?.width || 244) / 2, y: position.y - Number(node.style?.height || 146) / 2 }
    }
    const outgoing = new Map<string, string[]>()
    for (const edge of snapshotEdges) outgoing.set(edge.from, [...(outgoing.get(edge.from) || []), edge.to])
    const isLoop = (from: string, to: string) => {
      const seen = new Set<string>()
      const queue = [to]
      while (queue.length) {
        const current = queue.shift()!
        if (current === from) return true
        if (seen.has(current)) continue
        seen.add(current)
        queue.push(...(outgoing.get(current) || []))
      }
      return false
    }
    const runtimeEdges = runtime?.edges || []
    const flowEdges: Edge[] = snapshotEdges.map((edge, index) => {
      const runtimeEdge = runtimeEdges.find((item) => item.from === edge.from && item.to === edge.to && item.condition === String(edge.condition || ''))
      const traversed = Boolean(runtimeEdge?.traversed)
      const loop = isLoop(edge.from, edge.to)
      const exceptional = edge.outcome === 'failure' || edge.outcome === 'timeout'
      const labelParts = [loop ? tr('workspaceLoop') : '', runtimeEdge?.traversed && runtimeEdge.last_route ? `✓ ${runtimeEdge.last_route}` : edge.condition || '', edge.default ? tr('workspaceDefault') : '', exceptional ? (edge.outcome === 'failure' ? tr('scheduleFailed') : tr('workspaceTimeout')) : ''].filter(Boolean)
      const color = exceptional ? (edge.outcome === 'failure' ? '#d45d64' : '#d29337') : loop ? '#8c62c4' : traversed ? '#5264d9' : '#aeb4c5'
      return { id: `${edge.from}:${edge.to}:${index}`, source: edge.from, target: edge.to, label: labelParts.join(' · '), animated: traversed && nodeState(edge.to) === 'running', markerEnd: { type: MarkerType.ArrowClosed, color }, style: { stroke: color, strokeWidth: traversed || loop ? 2.2 : 1.3, strokeDasharray: loop || exceptional ? '6 4' : undefined, opacity: traversed || loop || exceptional ? 1 : .55 }, labelStyle: { fill: color, fontSize: 11, fontWeight: 600 }, labelBgStyle: { fill: 'var(--surface)', fillOpacity: .92 } }
    })
    const counts = flowNodes.reduce((value, node) => ({ ...value, [node.data.state]: (value[node.data.state] || 0) + 1 }), {} as Record<TeamFlowState, number>)
    return { nodes: flowNodes, edges: flowEdges, counts }
  }, [run, runtime, agents, tr])
  const selected = nodes.find((node) => node.id === selectedId) || nodes.find((node) => node.data.state === 'running') || nodes.find((node) => !['start', 'end'].includes(node.type || '')) || null
  const selectedTask = selected?.data.task
  const completion = Math.round(((counts.done || 0) / Math.max(1, nodes.length)) * 100)

  return <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
    <DialogContent className="flex h-[min(800px,calc(100vh-44px))] w-[min(1180px,100%)] max-w-none flex-col gap-0 overflow-hidden p-0 max-[720px]:h-[calc(100vh-20px)] max-[720px]:rounded-xl" onOpenAutoFocus={(event) => event.preventDefault()} hideClose aria-label={tr('workspaceFullWorkflowFor', { name: run.name || tr('workspaceWork') })}>
      <DialogTitle className="sr-only">{run.name || tr('uiFullWorkflow')}</DialogTitle>
      <header className="flex min-h-[54px] shrink-0 items-center gap-5 border-b border-border px-[18px]"><div className="min-w-0 flex-1"><span className="text-[10px] font-[650] tracking-[0.08em] text-primary">WORKFLOW RUNTIME</span><h2 className="m-0 mt-0.5 truncate text-[15px] font-[650]">{run.name || tr('uiFullWorkflow')}</h2></div><div className="flex items-center gap-[22px] max-[860px]:[&>span:nth-child(2)]:hidden"><span className="flex items-baseline gap-[5px] text-[10px] text-muted-foreground"><strong className="text-sm font-semibold tabular-nums text-foreground">{completion}%</strong>{tr('workspaceProgress')}</span><span className="flex items-baseline gap-[5px] text-[10px] text-muted-foreground"><strong className="text-sm font-semibold tabular-nums text-foreground">{nodes.length}</strong>{tr('workspaceStep')}</span><span className="flex items-baseline gap-[5px] text-[10px] text-muted-foreground"><strong className="text-sm font-semibold tabular-nums text-foreground">{counts.running || 0}</strong>{tr('uiRunningWorkbenchPanel')}</span></div><button type="button" className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-secondary/70 hover:text-foreground [&_svg]:size-4" onClick={onClose} aria-label={tr('workspaceCloseWorkflow')}><X /></button></header>
      <div className="rich-flow-body"><div className="flow-canvas"><ReactFlowProvider><ReactFlow nodes={nodes} edges={edges} nodeTypes={teamFlowNodeTypes} onNodeClick={(_, node) => setSelectedId(node.id)} nodesDraggable={false} nodesConnectable={false} elementsSelectable edgesFocusable={false} fitView minZoom={0.2} maxZoom={1.65} fitViewOptions={{ padding: 0.2 }} defaultEdgeOptions={{ type: 'smoothstep' }}><Background variant={BackgroundVariant.Dots} gap={20} size={1} /><MiniMap pannable zoomable nodeColor={(node) => node.data.state === 'done' ? '#35a078' : node.data.state === 'running' ? '#5264d9' : node.data.state === 'failed' ? '#d45d64' : '#aeb4c5'} /><Controls showInteractive={false} /></ReactFlow></ReactFlowProvider></div><aside className="flow-detail-panel">{selected ? <><div className="flex items-center gap-2.5"><span className={cn('grid size-6 shrink-0 place-items-center rounded-[7px] [&_svg]:size-3.5', selected.data.station.type === 'agent_task' ? 'bg-[#8c62c4]/10 text-[#7a52b7]' : selected.data.station.type === 'approval_task' ? 'bg-[#d49a3e]/15 text-[#bd7c22]' : selected.data.station.type === 'wait_task' ? 'bg-[#32819a]/10 text-[#32819a]' : 'bg-primary/10 text-primary')}>{selected.data.station.type === 'agent_task' ? <Bot /> : selected.data.station.type === 'approval_task' ? <BadgeCheck /> : selected.data.station.type === 'wait_task' ? <Clock3 /> : <Workflow />}</span><div className="min-w-0"><small className="text-[9px] text-muted-foreground">{selected.data.station.type === 'agent_task' ? tr('workspaceAgentTask') : selected.data.station.type === 'approval_task' ? tr('workspaceApprovalStep') : selected.data.station.type === 'wait_task' ? tr('workspaceWaitStep') : ['start', 'end'].includes(selected.data.station.type || '') ? tr('workspaceStructuralNode') : tr('workspaceManualTask')}</small><h3 className="m-0 mt-0.5 truncate text-sm font-semibold">{selected.data.station.name}</h3></div></div><span className={cn('mt-4 inline-flex rounded-full px-2 py-[5px] text-[9px] font-[620]', selected.data.state === 'done' ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400' : selected.data.state === 'running' ? 'bg-primary/10 text-primary' : selected.data.state === 'waiting' ? 'bg-amber-500/10 text-amber-600 dark:text-amber-400' : selected.data.state === 'failed' ? 'bg-red-500/10 text-red-600 dark:text-red-400' : 'bg-accent text-muted-foreground')}>{flowStateLabel[selected.data.state]}</span><dl className="m-0 mt-4 flex flex-col"><div className="flex justify-between gap-2.5 border-b border-border py-[9px]"><dt className="text-[10px] text-muted-foreground">{tr('workspaceOwner')}</dt><dd className="m-0 truncate text-[10px] font-medium">{selected.data.actor}</dd></div><div className="flex justify-between gap-2.5 border-b border-border py-[9px]"><dt className="text-[10px] text-muted-foreground">{tr('workspaceCurrentRound')}</dt><dd className="m-0 truncate text-[10px] font-medium">{selectedTask ? taskRoundLabel(tr, selectedTask) : tr('workspaceNotStarted')}</dd></div><div className="flex justify-between gap-2.5 border-b border-border py-[9px]"><dt className="text-[10px] text-muted-foreground">{tr('workspaceTaskStatus')}</dt><dd className="m-0 truncate text-[10px] font-medium">{selectedTask?.status || tr('workspaceWaitingForWorkflow')}</dd></div></dl><section className="mt-4 rounded-[10px] bg-secondary/70 p-[11px]"><strong className="text-[10px]">{tr('workspaceStepDescription')}</strong><p className="m-0 mt-[5px] text-[10px] leading-[1.55] text-muted-foreground">{selected.data.station.hint || selectedTask?.message || tr('workspaceNoDescriptionForThisStepYet')}</p></section>{selectedTask && <section className="mt-4 rounded-[10px] bg-secondary/70 p-[11px]"><strong className="text-[10px]">{tr('workspaceLatestProgress')}</strong><p className="m-0 mt-[5px] text-[10px] leading-[1.55] text-muted-foreground">{selectedTask.message || tr('workspaceIsWorkingOnThisStep', { actor: selected.data.actor })}</p><time className="mt-[7px] block text-[9px] text-muted-foreground">{displayTime(selectedTask.updated_at)}</time></section>}</> : <div className="flex h-full flex-col items-center justify-center gap-2 text-[10px] text-muted-foreground"><Workflow className="size-[25px]" /><span>{tr('workspaceSelectAStepToViewDetails')}</span></div>}</aside></div>
      <footer className="flex min-h-[44px] shrink-0 items-center justify-between border-t border-border bg-card px-[17px]"><div className="flex items-center gap-3 text-[10px] text-muted-foreground max-[720px]:hidden"><span className="flex items-center gap-[5px]"><i className="size-[7px] rounded-full bg-[#35a078]" />{tr('stateDone')}</span><span className="flex items-center gap-[5px]"><i className="size-[7px] rounded-full bg-primary ring-[3px] ring-primary/10" />{tr('stateRunning')}</span><span className="flex items-center gap-[5px]"><i className="size-[7px] rounded-full bg-[#d49a3e]" />{tr('workspaceWaiting')}</span><span className="flex items-center gap-[5px]"><i className="size-[7px] rounded-full bg-[#d45d64]" />{tr('workspaceError')}</span><span className="flex items-center gap-[5px]"><i className="size-[7px] rounded-full bg-[#8c62c4]" />{tr('workspaceLoopPath')}</span></div><p className="m-0 text-[9px] text-muted-foreground">{tr('workspaceSelectAStepToSeeTheTask')}</p></footer>
    </DialogContent>
  </Dialog>
}

type EditorNodeData = Record<string, unknown> & { station: PipelineStation; label: string }
function getEdgeOutcomes(tr: ReturnType<typeof useMessages>):Record<NonNullable<PipelineEdge['outcome']>,string> {
  return {success:tr('workOnSuccess'),failure:tr('workOnFailure'),timeout:tr('workOnTimeout'),always:tr('workAlwaysContinue')}
}
function getEditableStationTypes(tr: ReturnType<typeof useMessages>): Array<{ value: PipelineStationType; label: string }> {
  return [
    { value: 'human_task', label: tr('workspaceManualTask') }, { value: 'agent_task', label: tr('workspaceAgentTask') },
    { value: 'approval_task', label: tr('workApprovalTask') }, { value: 'wait_task', label: tr('workWaitTask') },
    { value: 'parallel_gateway', label: tr('workspaceParallelGateway') }, { value: 'exclusive_gateway', label: tr('workspaceConditionalGateway') },
  ]
}

export function WorkGraphEditor({ graph, people, currentUsername, onClose, onSave, teamWorkflow = false, workingCopies = false }: { workingCopies?:boolean; teamWorkflow?: boolean; graph: PipelineGraph; people: Subject[]; currentUsername: string; onClose: () => void; onSave: (graph: PipelineGraph) => void }) {
  const tr = useMessages()
  const editableStationTypes = getEditableStationTypes(tr)
  const edgeOutcomes = getEdgeOutcomes(tr)
  const stationTypes = teamWorkflow ? editableStationTypes.filter(item => item.value!=='wait_task') : editableStationTypes
  const initialNodes = graph.stations.map((station) => ({
    id: station.id,
    position: station.layout || { x: 240, y: 120 },
    data: { station, label: station.name },
    className: `editor-node editor-node-${station.type}`,
  } satisfies Node<EditorNodeData>))
  const initialEdges = graph.edges.map((edge, index) => ({ id: `${edge.from}:${edge.to}:${index}`, source: edge.from, target: edge.to,
    label: edge.outcome&&edge.outcome!=='success'?edgeOutcomes[edge.outcome]:edge.default?tr('workspaceDefault'):edge.condition||undefined,
    data: { condition: edge.condition || '', default: Boolean(edge.default), outcome:edge.outcome }, markerEnd: { type: MarkerType.ArrowClosed } } satisfies Edge<Record<string, unknown>>))
  const [nodes, setNodes, onNodesChange] = useNodesState<Node<EditorNodeData>>(initialNodes)
  const [edges, setEdges, onEdgesChange] = useEdgesState(initialEdges)
  const [selectedNodeId, setSelectedNodeId] = useState(initialNodes.find((node) => !['start', 'end'].includes(node.data.station.type))?.id || '')
  const [selectedEdgeId, setSelectedEdgeId] = useState('')
  const selectedNode = nodes.find((node) => node.id === selectedNodeId)
  const updateStation = (patch: Partial<PipelineStation>) => setNodes((current) => current.map((node) => node.id === selectedNodeId ? { ...node, className: `editor-node editor-node-${patch.type || node.data.station.type}`, data: { ...node.data, station: { ...node.data.station, ...patch }, label: patch.name ?? node.data.station.name } } : node))
  const changeStationType=(type:PipelineStationType)=>{
    const previous=selectedNode?.data.station.execution_policy
    const timeout=previous?.timeout_seconds
    const execution_policy=type==='agent_task'?previous:timeout&&['human_task','approval_task'].includes(type)?{timeout_seconds:timeout}:undefined
    updateStation({type,actor_user:teamWorkflow&&['human_task','approval_task'].includes(type)?currentUsername:undefined,
      actor_agent:undefined,working_files:undefined,execution_policy})
    if(!['agent_task','human_task'].includes(type))setEdges(current=>current.map(edge=>edge.source===selectedNodeId&&edge.data?.outcome&&edge.data.outcome!=='success'
      ?{...edge,data:{...edge.data,outcome:undefined},label:undefined}:edge))
  }
  const onConnect = (connection: Connection) => {
    if (!connection.source || !connection.target || connection.source === connection.target || edges.some((edge) => edge.source === connection.source && edge.target === connection.target)) return
    setEdges((current) => addEdge({ ...connection, id: `${connection.source}:${connection.target}:${crypto.randomUUID()}`, data: { condition: '', default: false, outcome:undefined }, markerEnd: { type: MarkerType.ArrowClosed } }, current))
  }
  const addNode = (type: PipelineStationType) => {
    const id = `node-${crypto.randomUUID().slice(0, 8)}`
    const label = editableStationTypes.find((item) => item.value === type)?.label || tr('workspaceNewStep')
    const station: PipelineStation = { id, name: label, type, ...(['human_task', 'approval_task'].includes(type) ? { actor_user: currentUsername } : {}), ...(!['parallel_gateway', 'exclusive_gateway'].includes(type) ? { hint: tr('workspaceDescribeTheTaskAndWhatASuccessful') } : {}) }
    setNodes((current) => [...current, { id, position: { x: 220 + (current.length % 3) * 70, y: 130 + current.length * 32 }, data: { station, label }, className: `editor-node editor-node-${type}` }])
    setSelectedNodeId(id); setSelectedEdgeId('')
  }
  const removeSelected = () => {
    if (selectedEdgeId) { setEdges((current) => current.filter((edge) => edge.id !== selectedEdgeId)); setSelectedEdgeId(''); return }
    if (!selectedNode || ['start', 'end'].includes(selectedNode.data.station.type)) return
    setNodes((current) => current.filter((node) => node.id !== selectedNode.id))
    setEdges((current) => current.filter((edge) => edge.source !== selectedNode.id && edge.target !== selectedNode.id))
    setSelectedNodeId('')
  }
  const autoLayout = () => {
    const layout = new dagre.graphlib.Graph().setDefaultEdgeLabel(() => ({}))
    layout.setGraph({ rankdir: 'TB', ranksep: 70, nodesep: 48 })
    nodes.forEach((node) => layout.setNode(node.id, { width: 170, height: 62 }))
    edges.forEach((edge) => layout.setEdge(edge.source, edge.target))
    dagre.layout(layout)
    setNodes((current) => current.map((node) => { const point = layout.node(node.id); return { ...node, position: { x: point.x - 85, y: point.y - 31 } } }))
  }
  const starts = nodes.filter((node) => node.data.station.type === 'start')
  const ends = nodes.filter((node) => node.data.station.type === 'end')
  const taskNodes = nodes.filter((node) => !['start', 'end', 'parallel_gateway', 'exclusive_gateway'].includes(node.data.station.type))
  const outgoing = (id: string) => edges.filter((edge) => edge.source === id)
  const reachableFrom = (ids: string[], backwards = false) => {
    const reached = new Set(ids); const queue = [...ids]
    while (queue.length) { const id = queue.shift()!; edges.filter((edge) => backwards ? edge.target === id : edge.source === id).forEach((edge) => { const next = backwards ? edge.source : edge.target; if (!reached.has(next)) { reached.add(next); queue.push(next) } }) }
    return reached
  }
  const allReachable = starts.length === 1 && reachableFrom([starts[0].id]).size === nodes.length
  const allReachEnd = ends.length > 0 && reachableFrom(ends.map((node) => node.id), true).size === nodes.length
  const gatewaysValid = nodes.filter((node) => node.data.station.type === 'exclusive_gateway').every((node) => {
    const paths = outgoing(node.id)
    return paths.length > 0 && paths.filter((edge) => Boolean(edge.data?.default) || !String(edge.data?.condition || '')).length === 1
  })
  const tasksValid = taskNodes.length > 0 && taskNodes.every((node) => node.data.station.hint?.trim() && (node.data.station.type !== 'agent_task' || node.data.station.actor_agent) && (node.data.station.type !== 'approval_task' || node.data.station.actor_user))
  const timeoutValid = taskNodes.every(node=>{const timeout=node.data.station.execution_policy?.timeout_seconds;return timeout===undefined||Number.isInteger(timeout)&&timeout>=1&&timeout<=604800})
  const valid = starts.length === 1 && ends.length > 0 && nodes.every((node) => node.data.station.name.trim()) && !edges.some((edge) => starts.some((node) => node.id === edge.target) || ends.some((node) => node.id === edge.source)) && allReachable && allReachEnd && gatewaysValid && tasksValid && timeoutValid
  const save = () => {
    if (!valid) return
    onSave({ ...graph, stations: nodes.map((node) => ({ ...node.data.station, layout: node.position })), edges: edges.map((edge) => ({ from: edge.source, to: edge.target, ...(edge.data?.condition ? { condition: String(edge.data.condition) } : {}), ...(edge.data?.default ? { default: true } : {}), ...(edge.data?.outcome?{outcome:edge.data.outcome}:{}) })) })
  }
  const humanOptions = people.filter((person) => person.kind === 'human' && person.name !== currentUsername)
  const agentOptions = people.filter((person) => person.kind === 'agent')

  const selectedEdge = edges.find((edge) => edge.id === selectedEdgeId)
  const selectedEdgeSource = selectedEdge ? nodes.find((node) => node.id === selectedEdge.source) : null
  const selectedStation=selectedNode?.data.station
  const timeoutEditor=selectedStation&&['agent_task','human_task','approval_task'].includes(selectedStation.type)&&<label className="flex flex-col gap-1.5 text-[10px] font-medium text-muted-foreground">
    {tr('workspaceTimeLimitSeconds')}<Input type="number" min={1} max={604800} value={selectedStation.execution_policy?.timeout_seconds??''} onChange={event=>{
      const timeout=event.target.valueAsNumber,retry=selectedStation.execution_policy?.retry
      updateStation({execution_policy:Number.isNaN(timeout)?retry?{retry}:undefined:{...selectedStation.execution_policy,timeout_seconds:timeout}})
    }}/>
  </label>
  const outcomeEditor=selectedEdge&&['agent_task','human_task'].includes(selectedEdgeSource?.data.station.type??'')&&<label className="flex flex-col gap-1.5 text-[10px] font-medium text-muted-foreground">
    {tr('workspaceConditionToContinue')}<NativeSelect value={selectedEdge.data?.outcome??'success'} onChange={event=>{
      const outcome=event.target.value as NonNullable<PipelineEdge['outcome']>
      setEdges(current=>current.map(edge=>edge.id===selectedEdge.id&&edge.data?{...edge,data:{...edge.data,outcome},label:outcome==='success'?undefined:edgeOutcomes[outcome]}:edge))
    }}>{Object.entries(edgeOutcomes).map(([value,label])=><option key={value} value={value}>{label}</option>)}</NativeSelect>
  </label>
  const workingCopyEditor=workingCopies&&selectedNode?.data.station.type==='agent_task'&&<label className="flex flex-col gap-1.5 text-[10px] text-muted-foreground">
    {tr('workspaceGroupFilesToEditOptional')}
    <Textarea key={selectedNode.id} aria-label={tr('workspaceWorkingCopyPaths')} className="min-h-[90px] text-[11px]" defaultValue={(selectedNode.data.station.working_files??[]).join('\n')}
      onChange={event=>{const paths=event.target.value.split('\n').map(p=>p.trim()).filter(Boolean);updateStation({working_files:paths.length?paths:undefined})}}
      placeholder={tr('workspaceOneRelativePathPerLineForExample')}/>
    <span>{tr('workspaceTheSystemKeepsTheOriginalsAndGives')}</span>
  </label>
  const updateEdge = (condition: string, isDefault: boolean) => setEdges((current) => current.map((edge) => edge.id === selectedEdgeId ? { ...edge, data: { ...edge.data, condition: isDefault ? '' : condition, default: isDefault }, label: isDefault ? tr('workspaceDefault') : condition || undefined } : edge))

  return <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
    <DialogContent className="flex h-[min(820px,calc(100vh-52px))] w-[min(1180px,100%)] max-w-none flex-col gap-0 overflow-hidden p-0 max-[720px]:h-[calc(100vh-20px)] max-[720px]:rounded-xl" onOpenAutoFocus={(event) => event.preventDefault()} hideClose aria-label={tr('workspaceDesignWorkflow')}>
      <DialogTitle className="sr-only">{tr('workspaceDesignWorkflow')}</DialogTitle>
      <header className="flex min-h-[54px] shrink-0 items-center gap-5 border-b border-border px-[18px]"><div className="min-w-0 flex-1"><span className="text-[10px] font-[650] tracking-[0.08em] text-primary">WORKFLOW DESIGNER</span><h2 className="m-0 mt-0.5 truncate text-[15px] font-[650]">{tr('workspaceDesignWorkflow')}</h2></div><button type="button" className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-secondary/70 hover:text-foreground [&_svg]:size-4" onClick={onClose} aria-label={tr('workspaceCloseWorkflowEditor')}><X /></button></header>
      <div className="flex min-h-[48px] shrink-0 items-center gap-[7px] border-b border-border px-3 py-[7px]"><div className="flex min-w-0 flex-1 gap-[5px] overflow-x-auto">{stationTypes.map((item) => <button type="button" key={item.value} className="flex h-[31px] shrink-0 cursor-pointer items-center gap-[5px] rounded-[7px] border border-border bg-card px-[9px] text-[10px] text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground [&_svg]:size-[13px]" onClick={() => addNode(item.value)}><Plus />{item.label}</button>)}</div><button type="button" className="flex h-[31px] shrink-0 cursor-pointer items-center gap-[5px] rounded-[7px] border border-border bg-card px-[9px] text-[10px] text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground [&_svg]:size-[13px]" onClick={autoLayout}><LayoutGrid />{tr('workspaceAutoLayout')}</button><button type="button" className="flex h-[31px] shrink-0 cursor-pointer items-center gap-[5px] rounded-[7px] border border-border bg-card px-[9px] text-[10px] text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground disabled:cursor-default disabled:opacity-40 [&_svg]:size-[13px]" disabled={!selectedEdgeId && (!selectedNode || ['start', 'end'].includes(selectedNode.data.station.type))} onClick={removeSelected}><Trash2 />{tr('workspaceDeleteSelection')}</button></div>
      <div className="graph-editor-body"><div className="graph-editor-canvas"><ReactFlowProvider><ReactFlow nodes={nodes} edges={edges} onNodesChange={onNodesChange} onEdgesChange={onEdgesChange} onConnect={onConnect} onNodeClick={(_, node) => { setSelectedNodeId(node.id); setSelectedEdgeId('') }} onEdgeClick={(_, edge) => { setSelectedEdgeId(edge.id); setSelectedNodeId('') }} onPaneClick={() => { setSelectedNodeId(''); setSelectedEdgeId('') }} fitView minZoom={0.25} maxZoom={1.8} defaultEdgeOptions={{ type: 'smoothstep' }}><Background variant={BackgroundVariant.Dots} gap={20} /><MiniMap pannable zoomable /><Controls showInteractive={false} /></ReactFlow></ReactFlowProvider></div><aside className="flex min-h-0 flex-col gap-[13px] overflow-y-auto border-l border-border bg-card p-[15px]">{selectedNode ? <><span className="text-[10px] font-[650] tracking-[0.06em] text-muted-foreground uppercase">{tr('workspaceStepSettings')}</span><label className="flex flex-col gap-1.5 text-[10px] font-medium text-muted-foreground">{tr('workspaceStepName')}<Input className="h-9 text-[11px]" value={selectedNode.data.station.name} onChange={(event) => updateStation({ name: event.target.value })} /></label>{!['start', 'end'].includes(selectedNode.data.station.type) && <><label className="flex flex-col gap-1.5 text-[10px] font-medium text-muted-foreground">{tr('workspaceStepType')}<NativeSelect className="h-9 text-[11px]" value={selectedNode.data.station.type} onChange={(event) => changeStationType(event.target.value as PipelineStationType)}>{stationTypes.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}</NativeSelect></label>{selectedNode.data.station.type === 'agent_task' ? <label className="flex flex-col gap-1.5 text-[10px] font-medium text-muted-foreground">{tr('workspaceAssignedAgent')}<NativeSelect className="h-9 text-[11px]" value={selectedNode.data.station.actor_agent || ''} onChange={(event) => updateStation({ actor_agent: event.target.value || undefined })}><option value="">{tr('workspaceChooseAnAgent')}</option>{agentOptions.map((person) => <option key={person.id} value={person.agent?.id}>{person.name}</option>)}</NativeSelect></label> : !['parallel_gateway', 'exclusive_gateway', 'wait_task'].includes(selectedNode.data.station.type) && <label className="flex flex-col gap-1.5 text-[10px] font-medium text-muted-foreground">{tr('workspaceOwner')}<NativeSelect className="h-9 text-[11px]" value={selectedNode.data.station.actor_user || ''} onChange={(event) => updateStation({ actor_user: event.target.value || undefined })}><option value="" disabled={teamWorkflow}>{teamWorkflow ? tr('workspaceChooseAnOwner') : tr('workspaceAssignAtRuntime')}</option><option value={currentUsername}>{tr('workspaceMe', { name: currentUsername })}</option>{humanOptions.map((person) => <option key={person.id} value={person.name}>{person.name}</option>)}</NativeSelect></label>}<label className="flex flex-col gap-1.5 text-[10px] font-medium text-muted-foreground">{tr('workspaceStepDescription')}<Textarea className="min-h-[80px] text-[11px] leading-[1.5]" rows={5} value={selectedNode.data.station.hint || ''} onChange={(event) => updateStation({ hint: event.target.value || undefined })} placeholder={tr('workspaceDeliverablesAcceptanceCriteriaOrNotes')} /></label>{timeoutEditor}{workingCopyEditor}</>}</> : selectedEdge && selectedEdgeSource?.data.station.type === 'exclusive_gateway' ? <><span className="text-[10px] font-[650] tracking-[0.06em] text-muted-foreground uppercase">{tr('workspaceBranchSettings')}</span><label className="flex flex-row items-center gap-2 text-[10px] font-medium text-foreground"><Checkbox checked={Boolean(selectedEdge.data?.default)} onCheckedChange={(checked) => updateEdge(String(selectedEdge.data?.condition || ''), checked === true)} />{tr('workspaceSetAsDefaultBranch')}</label>{!selectedEdge.data?.default && <label className="flex flex-col gap-1.5 text-[10px] font-medium text-muted-foreground">{tr('workspaceBranchCondition')}<Input className="h-9 text-[11px]" value={String(selectedEdge.data?.condition || '')} onChange={(event) => updateEdge(event.target.value, false)} placeholder={tr('workspaceEGApprovedTrue')} /></label>}<p className="m-0 text-[10px] leading-[1.55] text-muted-foreground">{tr('workspaceEachConditionalGatewayNeedsExactlyOneDefault')}</p></> : outcomeEditor || (selectedEdgeId ? <div className="flex min-h-[220px] flex-col items-center justify-center gap-[7px] text-center text-muted-foreground"><GitFork className="size-6" /><strong className="text-xs text-muted-foreground">{tr('workspaceConnectionSelected')}</strong><span className="max-w-[220px] text-[10px] leading-[1.5]">{tr('workspaceDeleteItToReconnectTheSteps')}</span></div> : <div className="flex min-h-[220px] flex-col items-center justify-center gap-[7px] text-center text-muted-foreground"><Workflow className="size-6" /><strong className="text-xs text-muted-foreground">{tr('workspaceSelectAStep')}</strong><span className="max-w-[220px] text-[10px] leading-[1.5]">{tr('workspaceDragStepsToRepositionThemDragFrom')}</span></div>)}</aside></div>
      <footer className="flex min-h-[55px] shrink-0 items-center justify-between border-t border-border px-[13px] py-2 text-[10px] text-muted-foreground"><span>{nodes.length} {tr('workspaceSteps')} {edges.length} {tr('workspaceConnections')}{!valid ? ' ' + tr('workspaceCompleteTheStepDescriptionsOwnersAndValid') : ''}</span><div className="flex gap-2"><Button variant="secondary" size="sm" onClick={onClose}>{tr('uiCancel')}</Button><Button size="sm" disabled={!valid} onClick={save}><Check />{tr('workspaceSaveWorkflow')}</Button></div></footer>
    </DialogContent>
  </Dialog>
}
