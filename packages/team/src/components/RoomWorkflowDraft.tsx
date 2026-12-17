import { useMessages } from '../messages.i18n'
import { useEffect, useRef, useState } from 'react'
import { LoaderCircle, Sparkles } from 'lucide-react'
import { api, type PipelineGraph } from '../api'
import { Button } from './ui/button'

export function RoomWorkflowDraft({ roomId, instruction, disabled, onDraft }: { roomId: string; instruction: string; disabled?: boolean; onDraft: (graph: PipelineGraph) => void }) {
  const tr = useMessages()
  const [busy, setBusy] = useState(false), [error, setError] = useState('')
  const current = useRef(0)
  const pending = useRef<AbortController | null>(null)
  useEffect(() => {
    current.current++; pending.current?.abort(); pending.current = null; setBusy(false); setError('')
    return () => { current.current++; pending.current?.abort() }
  }, [roomId, instruction])
  const generate = async () => {
    if (busy) return
    const generation = ++current.current
    const controller = new AbortController(); pending.current = controller
    setBusy(true); setError('')
    try {
      const result = await api.draftRoomWorkflow(roomId, instruction, controller.signal)
      const { default: dagre } = await import('@dagrejs/dagre')
      if (generation !== current.current) return
      const layout = new dagre.graphlib.Graph().setDefaultEdgeLabel(() => ({}))
      layout.setGraph({ rankdir: 'TB', ranksep: 70, nodesep: 48 })
      result.graph.stations.forEach(station => layout.setNode(station.id, { width: 170, height: 62 }))
      result.graph.edges.forEach(edge => layout.setEdge(edge.from, edge.to)); dagre.layout(layout)
      onDraft({ ...result.graph, stations: result.graph.stations.map(station => ({ ...station, layout: { x: layout.node(station.id).x - 85, y: layout.node(station.id).y - 31 } })) })
    } catch (reason) { if (generation === current.current) setError(reason instanceof Error ? reason.message : String(reason)) }
    finally { if (generation === current.current) { pending.current = null; setBusy(false) } }
  }
  return <div className="grid gap-2 rounded-lg border border-primary/20 bg-primary/5 p-3">
    <Button variant="outline" disabled={disabled || busy || !instruction.trim()} onClick={() => void generate()}>{busy ? <LoaderCircle className="size-4 animate-spin" /> : <Sparkles className="size-4" />}{busy ? tr('workspaceGeneratingWorkflowDraft') : tr('workspaceDraftWorkflowWithAI')}</Button>
    <p className="text-[11px] leading-relaxed text-muted-foreground">{tr('workspaceAssignGroupMembersBasedOnTheWork')}</p>
    {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
  </div>
}
