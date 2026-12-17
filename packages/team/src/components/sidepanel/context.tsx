import { localText, useLanguage } from '../../language'
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { closePanelTab, initialPanel, openPanelTab, selectPanelTab, syncPanelTask, type Builtin, type PanelState, type PanelTab, type TaskBlock } from './state'
export type { Builtin, PanelTab } from './state'

type Panel = PanelState & {
  open(tab: PanelTab): void
  builtin(kind: Builtin): void
  select(id: string): void
  close(id: string): void
  dirty(id: string, value: boolean): void
  sync(block: TaskBlock): void
}
const Context = createContext<Panel | null>(null)
export const useSidePanel = () => useContext(Context)

export function SidePanelProvider({ scope, request, onReveal, children }: {
  scope: string; request: { kind: string; sequence: number }; onReveal(): void; children: ReactNode
}) {
  useLanguage()
  const [states, setStates] = useState<Record<string, PanelState>>({})
  const dirtyTabs = useRef(new Set<string>())
  const state = states[scope] || initialPanel()
  const update = useCallback((fn: (state: PanelState) => PanelState) => setStates(all => {
    const previous = all[scope] || initialPanel(), next = fn(previous)
    return next === previous ? all : { ...all, [scope]: next }
  }), [scope])
  const open = useCallback((tab: PanelTab) => { update(state => openPanelTab(state, tab)); onReveal() }, [update, onReveal])
  const builtin = useCallback((kind: Builtin) => open({ id: kind, kind, title: { files: localText("Files", "文件"), details: localText("Details", "详情"), new: localText("New tab", "新标签页") }[kind] }), [open])
  const dirty = useCallback((id: string, value: boolean) => {
    const key = JSON.stringify([scope, id])
    if (value) dirtyTabs.current.add(key)
    else dirtyTabs.current.delete(key)
  }, [scope])
  const sync = useCallback((block: TaskBlock) => update(state => syncPanelTask(state, block)), [update])
  const handledRequest = useRef(0)
  useEffect(() => {
    if (request.sequence === handledRequest.current) return
    handledRequest.current = request.sequence
    builtin(['files', 'details', 'new'].includes(request.kind) ? request.kind as Builtin : 'details')
  }, [request.sequence, request.kind, builtin])
  const tabs = state.tabs.map(tab => {
    if (tab.kind === 'task' || tab.kind === 'file') return tab
    const title = { files: localText('Files', '文件'), details: localText('Details', '详情'), new: localText('New tab', '新标签页') }[tab.kind]
    return { ...tab, title }
  })
  return <Context.Provider value={{ ...state, tabs, open, builtin, dirty, sync,
    select: id => update(state => selectPanelTab(state, id)),
    close: id => {
      if (dirtyTabs.current.has(JSON.stringify([scope, id]))) { window.alert(localText("Save or cancel file edits before closing this tab.", "请先保存或取消文件编辑，再关闭标签。")); return }
      update(state => closePanelTab(state, id))
    },
  }}>{children}</Context.Provider>
}
