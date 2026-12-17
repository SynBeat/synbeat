import { desktopEnvironmentIdleMs } from './environmentPolicy.js'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { LocalWorkspaceAuthority, ensurePrivateDirectory } from '@synbeat/local-workspace'
import { createNativeSandbox, type NativeSandboxProcess } from '@synbeat/local-runtime'
import { REMOTE_TOOL_GRANT_MAX_TTL_MS, type RemoteToolOperation, type RemoteToolRun } from '@synbeat/types'
import type { NativeToolApproval } from './nativeToolAuthority.js'
import { acquireRunLease, releaseRunLease } from './runLease.js'
import { remoteToolExecutor } from './remoteToolExecutor.js'
import { SandboxFileClient } from './sandboxFileClient.js'

export interface RemoteToolEnvironment {
  execute(operation: RemoteToolOperation, signal: AbortSignal): Promise<{ output: string }>
  release(): Promise<void>
  close(): Promise<void>
}
export type RemoteToolSandboxFactory = ((input: {
  run: RemoteToolRun
  /** Resolved exclusively from device-owner consent, never a cloud-supplied path. */
  workspace: string
  signal: AbortSignal
  validate?(): Promise<void>
  approve?(request: NativeToolApproval, signal: AbortSignal): Promise<boolean>
}) => Promise<RemoteToolEnvironment>) & {
  reuse?(input: Request): Promise<RemoteToolEnvironment | undefined>
  close?(): Promise<void>
  invalidate?(sessionId: string): Promise<void>
}
type Request = Parameters<RemoteToolSandboxFactory>[0]
interface Resident {
  key: string; workspace: string; sessionId: string; busy: boolean; closed: boolean; lastUsed: number
  activate(request: Request): RemoteToolEnvironment
  close(): Promise<void>
}

/** No model channel or Harness enters this worker; Windows uses explicitly authorized user execution. */
export function createRemoteToolSandbox(input: { authorizeWindowsExecution?(): void; executable: string; entrypoint: string; runtimeRoots: string[]; stateRoot: string; protectedRoots: string[]; idleMs?: number; maxEnvironments?: number }): RemoteToolSandboxFactory {
  const residents = new Map<string, Resident>(), idleMs = input.idleMs ?? desktopEnvironmentIdleMs(), capacity = input.maxEnvironments ?? 4
  if (!Number.isSafeInteger(idleMs) || idleMs < 1 || idleMs > 86400_000 || !Number.isSafeInteger(capacity) || capacity < 1) throw new Error('Invalid tool environment pool policy.')
  let tail = Promise.resolve(), closingPool = false, usage = 0
  const serial = <T>(operation: () => Promise<T>): Promise<T> => { const work = tail.then(operation); tail = work.then(() => undefined, () => undefined); return work }
  const create = async (initial: Request, key: string): Promise<Resident> => {
    let request = initial
    let idleTimer: ReturnType<typeof setTimeout> | undefined, runDeadline: ReturnType<typeof setTimeout> | undefined, authorityWatch: ReturnType<typeof setInterval> | undefined
    let resident: Resident | undefined
    request.signal.throwIfAborted()
    if (!Number.isSafeInteger(request.run.deadlineAt) || request.run.deadlineAt <= Date.now() || request.run.deadlineAt > Date.now() + REMOTE_TOOL_GRANT_MAX_TTL_MS) throw new Error('Tool Run deadline is invalid or expired.')
    await mkdir(input.stateRoot, { recursive: true, mode: 0o700 })
    const workspace = await realpath(request.workspace)
    const runRoot = await realpath(await mkdtemp(process.platform === 'win32' ? join(tmpdir(), 'ax-run-') : '/private/tmp/ax-run-'))
    try { ensurePrivateDirectory(runRoot) } catch (error) { await rm(runRoot, { recursive: true, force: true }); throw error }
    const s = request.run.scope, owner = { deviceId: s.nodeId, organizationId: s.organizationId, userId: s.userId, workspaceId: s.workspaceRef }
    const authority = new LocalWorkspaceAuthority({ managedRoot: input.stateRoot, protectedRoots: input.protectedRoots })
    let binding: Awaited<ReturnType<typeof authority.bind>> | undefined, lease: string | undefined, child: NativeSandboxProcess | undefined
    const commands = new Set<NativeSandboxProcess>()
    const launching = new Set<Promise<NativeSandboxProcess>>(), executing = new Set<Promise<unknown>>(), lifetime = new AbortController()
    let closing: Promise<void> | undefined, closed = false, initialized = false, client: SandboxFileClient | undefined
    const close = (): Promise<void> => closing ??= (async () => {
      closed = true
      if (resident) resident.closed = true
      clearTimeout(idleTimer); clearTimeout(runDeadline); clearInterval(authorityWatch)
      lifetime.abort()
      request.signal.removeEventListener('abort', abort)
      let revokeError: unknown
      try { if (binding) authority.revoke(binding.id, owner) } catch (error) { revokeError = error }
      await Promise.allSettled([...launching])
      const stopped = await Promise.allSettled([...(child ? [child] : []), ...commands].map(c => c.stop()))
      const failure = stopped.find(r => r.status === 'rejected')
      // Do not release a lease or erase recovery markers before all children stop.
      if (failure?.status === 'rejected') throw failure.reason
      await Promise.allSettled([...executing])
      if (revokeError) throw revokeError
      if (lease) await releaseRunLease(lease, runRoot)
      await rm(runRoot, { recursive: true, force: true })
      if (residents.get(key) === resident) residents.delete(key)
    })()
    const abort = () => { if (initialized) void close().catch(() => undefined); else lifetime.abort() }
    request.signal.addEventListener('abort', abort, { once: true })
    try {
      lease = await acquireRunLease(input.stateRoot, `directory:${workspace}`, runRoot)
      request.signal.throwIfAborted()
      binding = await authority.bind(owner, { mode: 'existing', path: workspace }, request.run.readOnly ? 'read' : 'write')
      const sandbox = await createNativeSandbox({ authorizeWindowsExecution: input.authorizeWindowsExecution, authority, stateRoot: input.stateRoot, protectedRoots: input.protectedRoots, runtimeReadRoots: input.runtimeRoots, hostExecutable: input.executable })
      request.signal.throwIfAborted()
      // The pooled worker belongs to the environment, not its first Run. Run
      // cancellation is attached/detached above and in activate()/release().
      child = await sandbox.launch({ bindingId: binding.id, owner, executable: input.executable, args: [input.entrypoint, ...(request.run.readOnly ? ['--read-only'] : [])], access: request.run.readOnly ? 'read' : 'write', timeoutMs: 86400_000, runRoot, leasePath: lease }, lifetime.signal)
      client = new SandboxFileClient(child)
      request.signal.throwIfAborted()
      const fileChild = child
      const sandboxCommand = async (command: string, cwd: string, timeoutMs: number, signal: AbortSignal) => {
        if (closed || request.run.readOnly) throw new Error('Tool environment is closed or read-only.')
        signal.throwIfAborted()
        const combined = AbortSignal.any([signal, request.signal, lifetime.signal])
        if (fileChild.runCommand) return fileChild.runCommand(command, cwd, Math.min(timeoutMs, Math.max(1, request.run.deadlineAt - Date.now())), combined)
        if (process.platform !== 'darwin' || cwd !== workspace) throw new Error('Supervised sandbox commands are unavailable; no host fallback.')
        const launch = sandbox.launch({ bindingId: binding!.id, owner, executable: '/bin/bash', args: ['-c', command], access: 'write', timeoutMs: Math.min(timeoutMs, Math.max(1, request.run.deadlineAt - Date.now())) }).then(task => { commands.add(task); return task })
        launching.add(launch)
        let task: NativeSandboxProcess
        try { task = await launch } finally { launching.delete(launch) }
        let output = Buffer.alloc(0), truncated = false
        const collect = (bytes: Buffer) => { const all = Buffer.concat([output, bytes]); truncated ||= all.length > 64000; output = all.subarray(Math.max(0, all.length - 64000)) }
        task.stdout.on('data', collect); task.stderr.on('data', collect); task.stdin.end()
        const stop = () => { void task.stop().catch(() => undefined) }
        combined.addEventListener('abort', stop, { once: true }); if (combined.aborted || closed) stop()
        try {
          const result = await task.wait; combined.throwIfAborted()
          return `${truncated ? '[output truncated]\n' : ''}${output.toString('utf8')}\n[exit code: ${result.exitCode}]${result.reason === 'timeout' ? '\n[timed out]' : ''}`
        } finally { combined.removeEventListener('abort', stop); commands.delete(task) }
      }
      const execute = remoteToolExecutor({ workspace, executable: input.executable, readOnly: request.run.readOnly, readRoots: input.runtimeRoots, sandboxWriteRoots: [join(runRoot, 'home'), join(runRoot, 'tmp')], getPermissionMode:()=>request.run.permissionMode||'request', approve: (approval, signal) => request.approve?.(approval, signal) ?? Promise.resolve(false), sandboxFile: (op, signal) => client!.execute(op, signal), sandboxCommand })
      initialized = true
      void child.wait.then(() => close(), () => close()).catch(() => undefined)
      resident = {
        key, workspace, sessionId: s.sessionId, busy: false, closed: false, lastUsed: ++usage, close,
        activate: next => {
          if (closed || resident!.busy) throw new Error('Tool environment is closed or busy.')
          clearTimeout(idleTimer); clearInterval(authorityWatch)
          request.signal.removeEventListener('abort', abort)
          request = next; resident!.busy = true
          request.signal.addEventListener('abort', abort, { once: true })
          runDeadline = setTimeout(() => { void close().catch(() => undefined) }, Math.max(1, request.run.deadlineAt - Date.now())); runDeadline.unref()
          let released = false
          return {
            close: async () => { if (!released) { released = true; await close() } },
            release: () => serial(async () => {
              if (released) return
              released = true
              if (closed || executing.size || launching.size || commands.size || request.signal.aborted || Date.now() >= request.run.deadlineAt) { await close(); return }
              request.signal.removeEventListener('abort', abort); clearTimeout(runDeadline)
              resident!.busy = false; resident!.lastUsed = ++usage
              const completedRequest = request
              const reclaim = () => serial(async () => { if (!resident!.busy && request === completedRequest) await close() })
              idleTimer = setTimeout(() => { void reclaim().catch(() => undefined) }, idleMs); idleTimer.unref()
              authorityWatch = setInterval(() => {
                if (resident!.busy || closed) return
                void completedRequest.validate?.().catch(reclaim).catch(() => undefined)
              }, 2000); authorityWatch.unref()
            }),
            execute: async (operation, signal) => {
              if (released || closed || !resident!.busy || request !== next || Date.now() >= request.run.deadlineAt) throw new Error('Tool Run has ended.')
              const operationPromise = (async () => {
                next.signal.throwIfAborted()
                await authority.resolve(binding!.id, owner, next.run.readOnly ? 'read' : 'write')
                if (released || closed || request !== next || !resident!.busy || Date.now() >= next.run.deadlineAt) throw new Error('Tool Run has ended.')
                lifetime.signal.throwIfAborted()
                return execute(operation, AbortSignal.any([signal, next.signal, lifetime.signal]))
              })()
              executing.add(operationPromise)
              try { return await operationPromise } finally { executing.delete(operationPromise) }
            },
          }
        },
      }
      return resident
    } catch (error) { await close(); throw error }
  }
  const acquire = (request: Request, existingOnly = false) => serial(async () => {
    request.signal.throwIfAborted()
    if (process.platform === 'win32') { if (!input.authorizeWindowsExecution) throw new Error('Windows 本机执行授权不可用。'); input.authorizeWindowsExecution() }
    if (closingPool) throw new Error('Tool environment pool is closed.')
    if (!Number.isSafeInteger(request.run.deadlineAt) || request.run.deadlineAt <= Date.now() || request.run.deadlineAt > Date.now() + REMOTE_TOOL_GRANT_MAX_TTL_MS) throw new Error('Tool Run deadline is invalid or expired.')
    const workspace = await realpath(request.workspace), { runId: _run, ...scope } = request.run.scope
    const key = JSON.stringify({ scope, workspace, readOnly: request.run.readOnly, projectMemory: Boolean(request.run.projectMemory) })
    if (existingOnly && !residents.has(key)) return undefined
    for (const old of residents.values()) {
      if (old.key === key) continue
      if (old.workspace === workspace || old.sessionId === scope.sessionId) {
        if (old.busy) throw new Error('Tool environment is busy.')
        await old.close()
      }
    }
    let resident = residents.get(key)
    if (resident?.busy) throw new Error('Tool environment is busy.')
    if (resident?.closed) { await resident.close(); residents.delete(key); resident = undefined }
    if (!resident) {
      if (residents.size >= capacity) {
        const idle = [...residents.values()].filter(r => !r.busy).sort((a, b) => a.lastUsed - b.lastUsed)[0]
        if (!idle) throw new Error('All tool environments are busy.')
        await idle.close()
      }
      resident = await create(request, key); residents.set(key, resident)
    }
    try { request.signal.throwIfAborted(); await request.validate?.(); return resident.activate(request) }
    catch (error) { await resident.close(); throw error }
  })
  const factory: RemoteToolSandboxFactory = async request => (await acquire(request))!
  factory.reuse = request => acquire(request, true)
  factory.invalidate = sessionId => serial(async () => { await Promise.all([...residents.values()].filter(r => r.sessionId === sessionId).map(r => r.close())) })
  factory.close = () => serial(async () => { closingPool = true; await Promise.all([...residents.values()].map(r => r.close())) })
  return factory
}
