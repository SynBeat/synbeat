import { EventEmitter } from 'node:events'

// Hints carry no data. Each wake still requires auth and a fresh SQL read.
const changes = new EventEmitter()
export function notifyPrivateTask(id: string) {
  changes.emit('job:' + id)
}

export function watchTaskChanges(id: string) {
  let pending = false
  let resume: (() => void) | undefined
  const notify = () => { pending = true; resume?.() }
  changes.on('job:' + id, notify)
  return {
    wait(timeoutMs = 500) {
      if (pending) {
        pending = false
        return Promise.resolve()
      }
      return new Promise<void>(resolve => {
        const finish = () => {
          clearTimeout(timer)
          resume = undefined
          pending = false
          resolve()
        }
        // Keep polling for device jobs and workers in other processes.
        const timer = setTimeout(finish, timeoutMs)
        resume = finish
      })
    },
    close() {
      changes.off('job:' + id, notify)
      resume?.()
    },
  }
}
