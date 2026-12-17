import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { ExecutableVersionCache } from './executable-version.js'

const directories: string[] = []
afterEach(async () => { await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true }))) })
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'synbeat-version-test-'))
  directories.push(directory)
  const command = join(directory, 'binary')
  await writeFile(command, 'first')
  return command
}

it('reuses a successful probe and rechecks when the executable changes', async () => {
  const command = await fixture(), cache = new ExecutableVersionCache()
  const probe = vi.fn(async () => '1.0')
  await cache.check(command, '1.0', probe)
  await cache.check(command, '1.0', probe)
  expect(probe).toHaveBeenCalledTimes(1)
  await writeFile(command, 'replacement binary')
  await cache.check(command, '1.0', probe)
  expect(probe).toHaveBeenCalledTimes(2)
})

it('never caches a rejected version, failed probe or PATH lookup', async () => {
  const command = await fixture(), cache = new ExecutableVersionCache()
  await expect(cache.check(command, '1.0', async () => '2.0')).rejects.toThrow('not certified')
  await expect(cache.check(command, '1.0', async () => { throw new Error('startup failed') })).rejects.toThrow('startup failed')
  const probe = vi.fn(async () => '1.0')
  await cache.check(command, '1.0', probe)
  await cache.check('opencode', '1.0', probe)
  await cache.check('opencode', '1.0', probe)
  expect(probe).toHaveBeenCalledTimes(3)
})

it('honors cancellation on cache hits and detects a removed executable', async () => {
  const command = await fixture(), cache = new ExecutableVersionCache()
  const probe = vi.fn(async () => '1.0')
  await cache.check(command, '1.0', probe)
  await expect(cache.check(command, '1.0', probe, AbortSignal.abort(new Error('cancelled')))).rejects.toThrow('cancelled')
  await rm(command)
  await expect(cache.check(command, '1.0', probe)).rejects.toThrow()
  expect(probe).toHaveBeenCalledTimes(1)
})
