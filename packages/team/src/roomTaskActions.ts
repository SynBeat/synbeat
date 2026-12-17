import { localText } from './language'
import { api } from './api'

/** Route controls using the task's storage backend, including followup checks. */
export async function stopRoomTask(roomId: string, taskId: string, postgres: boolean) {
  if (postgres) {
    const task = await api.controlRoomCloudTask(roomId, taskId, { type: 'cancel' })
    return task.state === 'cancelling' ? 'cancel_requested' : task.state
  }
  return (await api.cancelRoomAgentJob(roomId, taskId)).status
}

export async function retryCloudRoomJob(room: string, agent: string, id: string, requests: Map<string, string>) {
  const consent = await api.roomCloudSettings(room, agent)
  if (!consent.ready || !consent.consent_id) throw new Error(localText("Restore this agent’s permission to run in the group first.", "请先恢复该智能体在本群的执行授权。"))
  const key = id + ':' + consent.consent_id
  if (!requests.has(key)) requests.set(key, crypto.randomUUID())
  return api.retryRoomCloudTask(room, id, { request_id: requests.get(key)!, expected_consent_id: consent.consent_id })
}
