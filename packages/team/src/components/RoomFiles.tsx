import { useMessages } from '../messages.i18n'
import { usePanelVisible } from './sidepanel/visibility'
import { useEffect, useState } from 'react'
import { api, type Artifact, type RoomFileSpace } from '../api'
import { ConversationFiles, type ConversationFileReference } from './ConversationFiles'

export function RoomFiles({ roomId, workspaceId, artifacts, revision, onChanged, onReferenceFile }: { roomId: string; workspaceId: string; artifacts: Artifact[]; revision: number; onChanged(): void; onReferenceFile?: (file: ConversationFileReference) => void }) {
  const tr = useMessages()
  const visible = usePanelVisible()
  const sharedId = `group-shared:${workspaceId}`
  const [spaces, setSpaces] = useState<RoomFileSpace[]>([{ id: sharedId, name: tr('uiGroupFiles'), storage: 'hub', read_only: true }])
  const [selected, setSelected] = useState(sharedId)
  const [dirty, setDirty] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    if (!visible) return
    let alive = true, fetching = false
    const load = async () => {
      if (fetching || !alive || document.visibilityState !== 'visible') return
      fetching = true
      const results = await Promise.allSettled([api.roomFileSpaces(roomId, workspaceId), ...(window.synbeatDesktop?.version === 1 ? [api.localRoomFileSpaces(roomId, workspaceId)] : [])])
      fetching = false
      if (!alive) return
      setSpaces(current => results.flatMap((result, index) => result.status === 'fulfilled' ? result.value.items : current.filter(item => item.storage === (index === 0 ? 'hub' : 'local'))))
      setError(results.filter(result => result.status === 'rejected').map(result => (result as PromiseRejectedResult).reason?.message || tr('uiFileAreaUnavailable')).join('；'))
    }
    void load()
    const timer = window.setInterval(() => void load(), 4000)
    return () => { alive = false; clearInterval(timer) }
  }, [roomId, workspaceId, revision, visible])
  const space = spaces.find(item => item.id === selected)
  const title = <select aria-label={tr('uiChooseFileArea')} value={selected} disabled={dirty} className="max-w-full rounded border-0 bg-transparent py-1 text-xs font-medium outline-none" onChange={event => setSelected(event.target.value)}>{spaces.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select>
  return <div>
    {(dirty || space?.busy) && <p className="mb-2 text-[10px] text-muted-foreground">{dirty ? tr('uiSaveOrCancelYourEditsBeforeSwitching') : tr('uiThisWorkspaceIsReadOnlyWhileThe')}</p>}
    {error && <p role="alert" className="mb-2 text-xs text-destructive">{error}</p>}
    {space ? <ConversationFiles locationLabel={space.name} key={space.id} workspaceId={space.id} title={title} readOnly={space.read_only} onDirtyChange={setDirty} onShareFile={selected !== sharedId && space.agent_id ? file => space.storage === 'local' ? api.shareLocalRoomFile(space.id, file.path) : api.shareRoomFile(roomId, workspaceId, space.agent_id!, file.path) : undefined} revision={revision} roomId={selected === sharedId ? roomId : undefined} artifacts={selected === sharedId ? artifacts : []} onChanged={onChanged} onReferenceFile={onReferenceFile ? file => onReferenceFile(selected === sharedId ? { ...file, workspaceId, path: space.canonical ? file.path : `shared/${file.path}` } : { ...file, roomId, parentWorkspaceId: workspaceId, location: space.name }) : undefined} /> : <><div>{title}</div><p className="py-6 text-xs text-muted-foreground">{tr('uiThisFileAreaIsUnavailableChooseAnother')}</p></>}

  </div>
}
