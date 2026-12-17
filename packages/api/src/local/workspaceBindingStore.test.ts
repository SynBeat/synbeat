import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createRequire } from 'node:module'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WorkspaceBindingStore } from '@synbeat/local-workspace/workspaceBindingStore'
import { LocalWorkspaceAuthority } from '@synbeat/local-workspace/workspaceAuthority'

let root: string
const owner = { deviceId: 'mac', organizationId: 'org', userId: 'alice', workspaceId: 'project' }
const roomId = 'room'
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'synbeat-consent-store-')))
  await mkdir(join(root, 'state'), { mode: 0o700 })
  await mkdir(join(root, 'project'))
})
afterEach(async () => { await rm(root, { recursive: true, force: true }) })
const store = () => new WorkspaceBindingStore(join(root, 'state', 'bindings'))
const authority = () => new LocalWorkspaceAuthority({ managedRoot: join(root, 'managed'), protectedRoots: [join(root, 'state')], store: store() })

describe('private persistent directory bindings', () => {
  it.each([['room', roomId], ['agent', { kind: 'agent' as const, id: 'private-agent' }]] as const)('loads %s consent in a separate process and observes durable unlink there', async (_kind, association) => {
    const first = authority(), binding = await first.bind(owner, { mode: 'existing', path: join(root, 'project') }, 'read', association)
    const script = `
      import { LocalWorkspaceAuthority } from ${JSON.stringify(new URL('../../../local-workspace/src/workspaceAuthority.ts', import.meta.url).href)};
      import { WorkspaceBindingStore } from ${JSON.stringify(new URL('../../../local-workspace/src/workspaceBindingStore.ts', import.meta.url).href)};
      const owner = ${JSON.stringify(owner)};
      const authority = new LocalWorkspaceAuthority({managedRoot: ${JSON.stringify(join(root, 'managed'))}, protectedRoots: [${JSON.stringify(join(root, 'state'))}], store: new WorkspaceBindingStore(${JSON.stringify(join(root, 'state', 'bindings'))})});
      const binding = authority.restore(owner, ${JSON.stringify(association)});
      console.log(JSON.stringify(binding ? {id:binding.id,access:binding.access,status:await authority.status(binding.id,owner)} : null));
    `
    const probe = async () => JSON.parse((await promisify(execFile)(process.execPath, ['--import', createRequire(import.meta.url).resolve('tsx'), '--input-type=module', '--eval', script], { timeout: 15_000, maxBuffer: 64 * 1024 })).stdout.trim())
    expect(await probe()).toEqual({ id: binding.id, access: 'read', status: 'available' })
    first.revoke(binding.id, owner)
    expect(await probe()).toBeNull()
  })
  it('restores exact owner, binding identity and read-only permission in a fresh host', async () => {
    const first = authority()
    const binding = await first.bind(owner, { mode: 'existing', path: join(root, 'project') }, 'read', roomId)
    const second = authority()
    expect(second.restore(owner, roomId)).toEqual(binding)
    expect(await second.resolve(binding.id, owner, 'read')).toEqual(binding)
    await expect(second.resolve(binding.id, owner, 'write')).rejects.toThrow('read-only')
    expect((await lstat(join(root, 'state', 'bindings'))).mode & 0o777).toBe(0o700)
    expect((await lstat(join(root, 'state', 'bindings', `${binding.id}.json`))).mode & 0o777).toBe(0o600)
  })
  it.each(['deviceId', 'organizationId', 'userId', 'workspaceId'] as const)('never restores another %s', async key => {
    await authority().bind(owner, { mode: 'existing', path: join(root, 'project') }, 'write', roomId)
    expect(authority().restore({ ...owner, [key]: 'other' }, roomId)).toBeNull()
    expect(authority().restore(owner, 'another-room')).toBeNull()
  })
  it('suspends active runs on close but keeps the descriptor for authenticated restoration', async () => {
    const first = authority(), binding = await first.bind(owner, { mode: 'existing', path: join(root, 'project') }, 'write', roomId)
    const stopped = vi.fn()
    first.onRevoked(binding.id, owner, stopped)
    first.suspend(binding.id, owner)
    expect(stopped).toHaveBeenCalledOnce()
    await expect(first.resolve(binding.id, owner, 'read')).rejects.toThrow('not authorized')
    expect(authority().restore(owner, roomId)).toEqual(binding)
  })
  it('keeps a missing directory associated, without recreating it or trusting a replacement', async () => {
    const binding = await authority().bind(owner, { mode: 'existing', path: join(root, 'project') }, 'write', roomId)
    await rename(binding.path, join(root, 'unplugged'))
    const restored = authority()
    expect(restored.restore(owner, roomId)?.id).toBe(binding.id)
    expect(await restored.status(binding.id, owner)).toBe('missing')
    await expect(lstat(binding.path)).rejects.toMatchObject({ code: 'ENOENT' })
    await mkdir(binding.path)
    expect(await restored.status(binding.id, owner)).toBe('changed')
    await expect(restored.resolve(binding.id, owner, 'write')).rejects.toThrow('identity changed')
    await rm(binding.path, { recursive: true }); await rename(join(root, 'unplugged'), binding.path)
    expect(await restored.status(binding.id, owner)).toBe('available')
  })
  it('notifies existing executions as soon as a directory identity check fails', async () => {
    const service = authority(), binding = await service.bind(owner, { mode: 'existing', path: join(root, 'project') }, 'write', roomId)
    const stopped = vi.fn(); service.onRevoked(binding.id, owner, stopped)
    await rename(binding.path, join(root, 'old'))
    expect(await service.status(binding.id, owner)).toBe('missing')
    expect(stopped).toHaveBeenCalledOnce()
    await service.status(binding.id, owner)
    expect(stopped).toHaveBeenCalledOnce()
  })
  it('reports lost directory permissions without discarding the saved association', async () => {
    const service = authority(), binding = await service.bind(owner, { mode: 'existing', path: join(root, 'project') }, 'write', roomId)
    await chmod(binding.path, 0o000)
    try {
      expect(await service.status(binding.id, owner)).toBe('unavailable')
      await expect(service.resolve(binding.id, owner, 'write')).rejects.toThrow('unavailable')
    } finally { await chmod(binding.path, 0o700) }
    expect(await service.status(binding.id, owner)).toBe('available')
    expect(authority().restore(owner, roomId)?.id).toBe(binding.id)
  })
  it('durably unlinks consent without deleting, reorganizing or moving project files', async () => {
    await writeFile(join(root, 'project', 'user.txt'), 'keep')
    const first = authority(), binding = await first.bind(owner, { mode: 'existing', path: join(root, 'project') }, 'write', roomId)
    first.revoke(binding.id, owner)
    expect(authority().restore(owner, roomId)).toBeNull()
    expect(await readFile(join(binding.path, 'user.txt'), 'utf8')).toBe('keep')
  })
  it('fails closed on corrupt records and unsafe catalog permissions', async () => {
    const binding = await authority().bind(owner, { mode: 'existing', path: join(root, 'project') }, 'write', roomId)
    await writeFile(join(root, 'state', 'bindings', `${binding.id}.json`), '{broken')
    expect(() => authority().restore(owner, roomId)).toThrow()
    await chmod(join(root, 'state', 'bindings'), 0o755)
    expect(() => authority().restore(owner, roomId)).toThrow('not private')
  })
  it('rejects a symlink catalog or saved record', async () => {
    await mkdir(join(root, 'elsewhere'))
    await symlink(join(root, 'elsewhere'), join(root, 'state', 'bindings'))
    await expect(authority().bind(owner, { mode: 'existing', path: join(root, 'project') }, 'write', roomId)).rejects.toThrow('Unsafe private storage resource.')
    await rm(join(root, 'state', 'bindings'))
    const binding = await authority().bind(owner, { mode: 'existing', path: join(root, 'project') }, 'write', roomId)
    const path = join(root, 'state', 'bindings', `${binding.id}.json`)
    await rename(path, join(root, 'record'))
    await symlink(join(root, 'record'), path)
    expect(() => store().find(owner, roomId)).toThrow('Unsafe private storage resource.')
  })
})
