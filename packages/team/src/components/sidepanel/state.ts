import { localText } from '../../language'
import type { WorkspaceFile } from '../../api'
import type { ConversationFilesProps } from '../ConversationFiles'
import type { AgentBlock } from '../../agentTurnPresentation'

export type Builtin = 'files' | 'details' | 'new'
export type TaskBlock = Extract<AgentBlock, { kind: 'tool' }>
export type PanelTab =
  | { id: string; title: string; kind: Builtin }
  | { id: string; title: string; kind: 'file'; props: ConversationFilesProps; entry: WorkspaceFile }
  | { id: string; title: string; kind: 'task'; block: TaskBlock }
export type PanelState = { tabs: PanelTab[]; active: string; history?: string[] }
export const initialPanel = (): PanelState => ({ tabs: [{ id: 'new', kind: 'new', title: localText("New tab", "新标签页") }], active: 'new' })

export function openPanelTab(state: PanelState, tab: PanelTab): PanelState {
  // Retain the original file source and its mounted editor when reopening.
  return selectPanelTab({ ...state, tabs: state.tabs.some(item => item.id === tab.id) ? state.tabs : [...state.tabs, tab] }, tab.id)
}

export function selectPanelTab(state: PanelState, id: string): PanelState {
  if (!state.tabs.some(tab => tab.id === id) || state.active === id) return state
  return { ...state, active: id, history: [...(state.history || []).filter(previous => previous !== id && previous !== state.active), state.active] }
}

export function closePanelTab(state: PanelState, id: string): PanelState {
  const index = state.tabs.findIndex(tab => tab.id === id)
  if (index < 0) return state
  const tabs = state.tabs.filter(tab => tab.id !== id)
  if (!tabs.length) return { tabs: [{ id: 'new', kind: 'new', title: localText("New tab", "新标签页") }], active: 'new' }
  const history = (state.history || []).filter(previous => tabs.some(tab => tab.id === previous))
  const active = state.active === id ? history.at(-1) || tabs[Math.min(index, tabs.length - 1)].id : state.active
  return { tabs, active, history: history.filter(previous => previous !== active) }
}

export function syncPanelTask(state: PanelState, block: TaskBlock): PanelState {
  const index = state.tabs.findIndex(tab => tab.kind === 'task' && tab.block.id === block.id)
  if (index < 0) return state
  const existing = state.tabs[index] as Extract<PanelTab, { kind: 'task' }>
  if (existing.block.state !== 'running' && block.state === 'running') return state
  if (JSON.stringify(existing.block) === JSON.stringify(block)) return state
  return { ...state, tabs: state.tabs.map((tab, i) => i === index ? { ...existing, block } : tab) }
}
