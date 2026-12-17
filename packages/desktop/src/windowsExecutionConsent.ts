import { readFile, writeFile, rename } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { assertPrivateStorage } from '@synbeat/local-workspace'

// Profile-local and versioned: previous workspace / AppContainer grants cannot satisfy this policy.
const policy = 'windows-user-execution-v1'
export async function windowsExecutionConsent(root: string, choose: (enabled: boolean) => Promise<boolean | undefined>) {
  const path = join(root, 'windows-execution-consent.json')
  let enabled = false, recorded = false
  try {
    assertPrivateStorage(path)
    const saved = JSON.parse(await readFile(path, 'utf8'))
    if (saved.policy === policy && typeof saved.enabled === 'boolean') { enabled = saved.enabled; recorded = true }
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  const change = async () => {
    const next = await choose(enabled)
    if (next === undefined) return false
    const temporary = path + '.' + randomUUID()
    await writeFile(temporary, JSON.stringify({ policy, enabled: next, acceptedAt: new Date().toISOString() }), { flag: 'wx', mode: 0o600 })
    assertPrivateStorage(temporary)
    await rename(temporary, path)
    const changed = enabled !== next
    enabled = next; recorded = true
    return changed
  }
  if (!recorded) await change()
  return { get enabled() { return enabled }, change, assertEnabled() {
    if (!enabled) throw new Error('Windows 本机执行尚未开启。请设备主人在电脑 App 的“文件 → 本机执行权限…”中确认授权。旧的文件夹授权不会自动开启本机执行。')
  } }
}
