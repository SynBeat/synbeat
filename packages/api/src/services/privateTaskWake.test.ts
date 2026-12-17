import {expect,it,vi} from 'vitest'
import {watchTaskChanges,notifyPrivateTask} from './privateTaskWake.js'

it('wakes matching streams, coalesces updates during reads and retains the cross-process poll',async()=>{
  vi.useFakeTimers()
  const stream=watchTaskChanges('a')
  try {
    const read=vi.fn()
    const waiting=stream.wait().then(read)
    notifyPrivateTask('b')
    await vi.advanceTimersByTimeAsync(20)
    expect(read).not.toHaveBeenCalled()
    notifyPrivateTask('a')
    await waiting
    notifyPrivateTask('a');notifyPrivateTask('a')
    await stream.wait()
    const next=stream.wait().then(read)
    await vi.advanceTimersByTimeAsync(499)
    expect(read).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    await next
    expect(read).toHaveBeenCalledTimes(2)
  } finally {stream.close();vi.useRealTimers()}
})
