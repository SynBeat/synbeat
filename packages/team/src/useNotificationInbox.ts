import { localText } from './language'
import { useCallback, useRef, useState, type SetStateAction } from 'react'
import { resourceOrganization } from './organizationContext'
import { api, type TeamNotification } from './api'

export function useNotificationInbox() {
  const [notifications, setItems] = useState<TeamNotification[]>([])
  const [clearing, setClearing] = useState(false)
  const [clearError, setClearError] = useState('')
  const busy = useRef(false)
  const dismissed = useRef(new Set<string>())
  // Roster and popover requests can finish after a clear. Never resurrect a
  // successfully dismissed notification from an older response or roster cache.
  const setNotifications = useCallback((value: SetStateAction<TeamNotification[]>) => {
    setItems(current => (typeof value === 'function' ? value(current) : value).filter(item => !dismissed.current.has(item.id)))
  }, [])

  const clearNotifications = async (target: 'read' | 'all' | { id: string }) => {
    if (busy.current) return
    busy.current = true
    setClearing(true)
    setClearError('')
    const selectedIds = notifications.filter(item => typeof target === 'string'
      ? target === 'all' || item.read_at
      : item.id === target.id).map(item => item.id)
    try {
      const scopes = new Set(selectedIds.map(resourceOrganization))
      const results = typeof target === 'string'
        ? await Promise.all([...scopes].map(org => api.clearNotifications(target, org)))
        : [await api.clearNotification(target.id)]
      const clearedIds = results.flatMap(result => result.cleared_ids)
      // Another device may already have cleared the selected rows. Also discard
      // our snapshot, but preserve notifications arriving after this action began.
      for (const id of [...selectedIds, ...clearedIds]) dismissed.current.add(id)
      setNotifications(current => current)
    } catch (error) {
      setClearError(error instanceof Error ? error.message : localText("Could not clear. Try again.", "清除失败，请重试"))
    } finally {
      busy.current = false
      setClearing(false)
    }
  }

  return { notifications, setNotifications, clearing, clearError, clearNotifications }
}
