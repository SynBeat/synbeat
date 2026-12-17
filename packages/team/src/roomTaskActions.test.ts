import { beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from './api'
import { retryCloudRoomJob, stopRoomTask } from './roomTaskActions'

vi.mock('./api', () => ({ api: { roomCloudSettings: vi.fn(), retryRoomCloudTask: vi.fn(), controlRoomCloudTask: vi.fn(), cancelRoomAgentJob: vi.fn() } }))

describe('room task cancellation routing', () => {
  beforeEach(() => vi.resetAllMocks())

  it.each(['cancelling', 'cancelled', 'completed'])('uses PostgreSQL controls and preserves the %s result', async state => {
    vi.mocked(api.controlRoomCloudTask).mockResolvedValue({ state } as Awaited<ReturnType<typeof api.controlRoomCloudTask>>)
    expect(await stopRoomTask('room', 'task', true)).toBe(state === 'cancelling' ? 'cancel_requested' : state)
    expect(api.controlRoomCloudTask).toHaveBeenCalledExactlyOnceWith('room', 'task', { type: 'cancel' })
    expect(api.cancelRoomAgentJob).not.toHaveBeenCalled()
  })

  it('keeps legacy tasks on their own cancellation route', async () => {
    vi.mocked(api.cancelRoomAgentJob).mockResolvedValue({ id: 'task', status: 'cancel_requested' })
    expect(await stopRoomTask('room', 'task', false)).toBe('cancel_requested')
    expect(api.cancelRoomAgentJob).toHaveBeenCalledExactlyOnceWith('room', 'task')
    expect(api.controlRoomCloudTask).not.toHaveBeenCalled()
  })

  it('surfaces authorization failures without retrying through a different backend', async () => {
    const error = new Error('无权操作')
    vi.mocked(api.controlRoomCloudTask).mockRejectedValue(error)
    await expect(stopRoomTask('room', 'task', true)).rejects.toBe(error)
    expect(api.cancelRoomAgentJob).not.toHaveBeenCalled()
  })
})

it('reuses the PG retry request after a lost response and checks current consent', async () => {
  const requests = new Map<string, string>()
  vi.mocked(api.roomCloudSettings).mockResolvedValue({ ready: true, consent_id: 'grant' } as Awaited<ReturnType<typeof api.roomCloudSettings>>)
  vi.mocked(api.retryRoomCloudTask).mockRejectedValueOnce(new Error('offline'))
  await expect(retryCloudRoomJob('room', 'agent', 'task', requests)).rejects.toThrow('offline')
  await retryCloudRoomJob('room', 'agent', 'task', requests)
  const calls = vi.mocked(api.retryRoomCloudTask).mock.calls
  expect(calls[0]).toEqual(['room', 'task', { request_id: expect.any(String), expected_consent_id: 'grant' }])
  expect(calls[1]).toEqual(calls[0])
})
