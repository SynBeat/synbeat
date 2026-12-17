import { afterEach, expect, it, vi } from 'vitest'
import { createSerialPoll } from './serialPoll'
afterEach(() => vi.useRealTimers())
it('joins refreshes and waits for completion before scheduling another request', async () => {
  vi.useFakeTimers()
  let finish!: () => void
  const task = vi.fn(() => new Promise<void>(resolve => { finish = resolve }))
  const poll = createSerialPoll(task, 5000)
  const first = poll.refresh()
  expect(poll.refresh()).toBe(first)
  await vi.advanceTimersByTimeAsync(20000)
  expect(task).toHaveBeenCalledTimes(1)
  finish(); await first
  await vi.advanceTimersByTimeAsync(4999)
  expect(task).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(1)
  expect(task).toHaveBeenCalledTimes(2)
  poll.stop(); finish()
  await vi.advanceTimersByTimeAsync(20000)
  expect(task).toHaveBeenCalledTimes(2)
})
it('skips hidden pages and recovers from a failed request', async () => {
  vi.useFakeTimers()
  let visible = false
  const task = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined)
  const poll = createSerialPoll(task, 5000, () => visible)
  await poll.refresh(); expect(task).not.toHaveBeenCalled()
  visible = true
  await expect(poll.refresh()).rejects.toThrow('offline')
  await vi.advanceTimersByTimeAsync(5000)
  expect(task).toHaveBeenCalledTimes(2)
  poll.stop()
})
