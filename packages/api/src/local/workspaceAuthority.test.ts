import { mkdtemp, mkdir, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LocalWorkspaceAuthority } from '@synbeat/local-workspace/workspaceAuthority'
let root: string
const owner = { deviceId: 'mac', organizationId: 'org', userId: 'alice', workspaceId: 'room' }
beforeEach(async () => { root = await realpath(await mkdtemp(join(tmpdir(), 'synbeat-authority-'))); await mkdir(join(root, 'state')); await mkdir(join(root, 'chosen')) })
afterEach(async () => { await rm(root, { recursive: true, force: true }) })
const authority = () => new LocalWorkspaceAuthority({ managedRoot: join(root, 'managed'), protectedRoots: [join(root, 'state')] })
describe('local workspace consent', () => {
  it('supports automatic directories and existing folders without modifying existing files', async () => {
    const service = authority()
    await writeFile(join(root, 'chosen', 'keep.txt'), 'original')
    const auto = await service.bind(owner, { mode: 'managed' })
    const chosen = await service.bind(owner, { mode: 'existing', path: join(root, 'chosen') })
    expect(auto.mode).toBe('managed'); expect(chosen.path).toBe(join(root, 'chosen'))
    expect(await readFile(join(root, 'chosen', 'keep.txt'), 'utf8')).toBe('original')
    expect((await service.resolve(chosen.id, owner, 'write')).id).toBe(chosen.id)
  })
  it.each(['deviceId', 'organizationId', 'userId', 'workspaceId'] as const)('rejects another %s', async field => {
    const service = authority(), binding = await service.bind(owner, { mode: 'managed' })
    await expect(service.resolve(binding.id, { ...owner, [field]: 'different' }, 'read')).rejects.toThrow('not authorized')
  })
  it('rejects incomplete runtime owner objects', async () => {
    const service = authority(), binding = await service.bind(owner, { mode: 'managed' })
    await expect(service.resolve(binding.id, {} as typeof owner, 'read')).rejects.toThrow('not authorized')
  })
  it('does not grant write access to a read-only binding', async () => {
    const service = authority(), binding = await service.bind(owner, { mode: 'existing', path: join(root, 'chosen') }, 'read')
    await expect(service.resolve(binding.id, owner, 'write')).rejects.toThrow('read-only')
  })
  it('refuses symlinks and directories containing protected state', async () => {
    const service = authority()
    await symlink(join(root, 'chosen'), join(root, 'link'))
    await expect(service.bind(owner, { mode: 'existing', path: join(root, 'link') })).rejects.toThrow('symlink')
    await expect(service.bind(owner, { mode: 'existing', path: root })).rejects.toThrow('protected')
  })
  it('requires fresh consent after the directory is replaced', async () => {
    const service = authority(), binding = await service.bind(owner, { mode: 'existing', path: join(root, 'chosen') })
    await rename(binding.path, join(root, 'old')); await mkdir(binding.path)
    await expect(service.resolve(binding.id, owner, 'read')).rejects.toThrow('identity changed')
  })
  it('notifies active execution owners when consent is revoked', async () => {
    const service = authority(), binding = await service.bind(owner, { mode: 'managed' })
    const notify = vi.fn()
    service.onRevoked(binding.id, owner, notify)
    expect(() => service.onRevoked(binding.id, { ...owner, userId: 'other' }, notify)).toThrow('owner mismatch')
    service.revoke(binding.id, owner)
    expect(notify).toHaveBeenCalledOnce()
    expect(() => service.onRevoked(binding.id, owner, notify)).toThrow('owner mismatch')
  })
  it('revokes one binding without deleting user files or widening another binding', async () => {
    const service = authority(), binding = await service.bind(owner, { mode: 'existing', path: join(root, 'chosen') })
    service.revoke(binding.id, owner)
    await expect(service.resolve(binding.id, owner, 'read')).rejects.toThrow('not authorized')
    const next = await service.bind(owner, { mode: 'existing', path: binding.path }, 'read')
    await expect(service.resolve(next.id, owner, 'write')).rejects.toThrow('read-only')
  })
})
