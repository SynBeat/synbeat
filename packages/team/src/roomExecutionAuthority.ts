import type { Identity, Room, RoomCloudTask } from './api'

export function isPostgresHub(capabilities: Identity['hub_capabilities']) {
  return Boolean(capabilities?.postgres_identity_preview || capabilities?.durable_events)
}

export function roomTaskBackend(room: Room | undefined, capabilities: Identity['hub_capabilities']): 'cloud' | 'legacy' | 'unavailable' {
  if (!room) return 'unavailable'
  if (!isPostgresHub(capabilities)) return room.execution_capabilities?.cloud_tasks ? 'cloud' : 'legacy'
  return room.execution_capabilities?.cloud_tasks && capabilities?.private_execution_control ? 'cloud' : 'unavailable'
}

export function isActiveRoomCloudTask(task: RoomCloudTask) {
  return !['completed','failed','cancelled','interrupted'].includes(task.state)
}

/** SQL consent belongs to one agent in one room, never to the group as a whole. */
export function roomPermissionSurface(room: Room, durable: boolean, desktop: boolean) {
  if (durable) return room.execution_capabilities?.cloud_tasks ? 'agent-consent' : 'unavailable'
  return desktop ? 'local' : 'legacy-group'
}

export function workbenchRoomTasks(tasks: RoomCloudTask[], dismissed: string[]) {
  const active: RoomCloudTask[] = [], retryable: RoomCloudTask[] = []
  for (const task of tasks) {
    if (isActiveRoomCloudTask(task) || task.requires_review || task.snapshot.approvals.length) active.push(task)
    else if (task.can_retry) retryable.push(task)
  }
  return { active, retryable, visible: retryable.filter(task => !dismissed.includes(task.id)) }
}
