import { useMessages } from '../messages.i18n'
import { useEffect, useState } from 'react'
import { api, type Room } from '../api'
import { Alert, AlertDescription, AlertIcon } from './ui/alert'
import { Button } from './ui/button'
import { EmptyCard, InsetGroup, PageHeader, Section } from './ui/detail-primitives'

const pageSize = 30

export function ArchivedRooms({ organization, onChanged }: { organization: string; onChanged: () => Promise<void> }) {
  const tr = useMessages()
  const [offset, setOffset] = useState(0)
  const [rooms, setRooms] = useState<Room[]>([])
  const [revision, setRevision] = useState(0)
  const [loading, setLoading] = useState(true)
  const [restoring, setRestoring] = useState('')
  const [error, setError] = useState('')

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setError('')
    api.archivedRooms(organization, offset, pageSize + 1, controller.signal).then(({ items }) => {
      if (controller.signal.aborted) return
      setRooms(items.filter(room => room.status === 'archived'))
      if (!items.length && offset) setOffset(offset - pageSize)
    }).catch(reason => {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : tr('uiCouldNotLoadArchives'))
    }).finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [organization, offset, revision])

  async function restore(room: Room) {
    if (!room.workspace_version || restoring) return
    setRestoring(room.id)
    setError('')
    try {
      await api.restoreWorkspace(organization, room.workspace_id, room.workspace_version)
      setRevision(value => value + 1)
      await onChanged()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : tr('uiCouldNotRestore'))
    } finally { setRestoring('') }
  }

  return (
    <div className="space-y-6">
      <PageHeader title={tr('uiArchives')} description={tr('uiReviewArchivedGroupsAndAgentTeamsAnd')} />
      <Section title={tr('uiArchivedGroupsAndTeams')} ariaLabel={tr('uiArchivedGroupsAndTeams')}>
        {error && (
          <Alert variant="destructive">
            <AlertIcon variant="destructive" />
            <AlertDescription className="flex items-center justify-between gap-2 text-xs">
              <span>{error}</span>
              <Button variant="ghost" size="sm" onClick={() => setRevision(value => value + 1)}>{tr('uiRefresh')}</Button>
            </AlertDescription>
          </Alert>
        )}
        {loading ? (
          <InsetGroup padded><p role="status" className="m-0 text-xs text-muted-foreground">{tr('uiLoadingArchivedRooms')}</p></InsetGroup>
        ) : rooms.length ? (
          <InsetGroup>
            {rooms.slice(0, pageSize).map(room => (
              <div key={room.id} className="flex items-center justify-between gap-3 px-4 py-3.5">
                <div className="min-w-0 flex-1">
                  <strong className="block break-words text-sm font-medium text-foreground">{room.name}</strong>
                  <p className="m-0 mt-0.5 text-xs text-muted-foreground">{room.conversation_kind === 'agent_team' ? tr('uiAgentTeam') : tr('uiGroupChat')} · {room.workspace_name}</p>
                </div>
                {room.workspace_version && (room.my_role === 'owner' || room.my_role === 'manager') && (
                  <Button size="sm" variant="outline" disabled={!!restoring} onClick={() => void restore(room)}>
                    {restoring === room.id ? tr('uiRestoring') : tr('uiRestoreWorkspace')}
                  </Button>
                )}
              </div>
            ))}
          </InsetGroup>
        ) : !error && <EmptyCard description={tr('uiNoArchivedGroupsOrTeams')} />}
        {!loading && (offset > 0 || rooms.length > pageSize) && (
          <div className="flex gap-2">
            {offset > 0 && <Button variant="outline" size="sm" disabled={!!restoring} onClick={() => setOffset(offset - pageSize)}>{tr('uiPrevious')}</Button>}
            {rooms.length > pageSize && <Button variant="outline" size="sm" disabled={!!restoring} onClick={() => setOffset(offset + pageSize)}>{tr('uiNextArchivedRooms')}</Button>}
          </div>
        )}
      </Section>
    </div>
  )
}
