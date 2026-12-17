import { realpath, stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'

/** Cache successful version probes only for an unchanged absolute executable.
 * PATH commands are checked on every launch because their resolution can vary. */
export class ExecutableVersionCache {
  private readonly checked = new Map<string, string>()

  private async identity(command: string): Promise<string | undefined> {
    if (!isAbsolute(command)) return undefined
    const path = await realpath(command)
    const info = await stat(path, { bigint: true })
    return [path, info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':')
  }

  async check(command: string, expected: string, probe: () => Promise<string>, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    const identity = await this.identity(command)
    const key = `${command}\0${expected}`
    if (identity !== undefined && this.checked.get(key) === identity) {
      signal?.throwIfAborted()
      return
    }
    const version = await probe()
    signal?.throwIfAborted()
    if (version !== expected) throw new Error(`OpenCode version ${version} is not certified; install ${expected}`)
    if (identity !== undefined && identity === await this.identity(command)) {
      if (this.checked.size >= 32) this.checked.delete(this.checked.keys().next().value!)
      this.checked.set(key, identity)
    }
  }
}
