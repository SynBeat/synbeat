import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { ExecutionNodeRegistration, NativeRuntimeSelection } from '@synbeat/types'
import { nativeRuntimeInstructionsDigest } from '@synbeat/security'
import { NativeCodexHost, NativeCodexJournal, type NativeCodexDeviceBinding } from '../../runtime-executor/src/native-codex.js'
import { privateDirectory } from './privateStore.js'
import { acquireRunLease, releaseRunLease } from './runLease.js'
import { CodexNativeInstallation } from './codexNativeInstallation.js'
import { codexNativePolicy, launchCodexNativeProcess } from './codexNativeProcess.js'
import type { NativeTaskHostFactory } from './nativeTaskPeer.js'
import type { NativeTaskOutcome } from './nativeTaskReceipts.js'
import { LocalRuntimeApprovals } from './localToolApprovals.js'

export interface NativeCodexLocalContext { workspace: string; workspaceRef: string; readOnly: boolean; instructions: string }
/** Main-process composition for a personally authorized native Codex account, distinct from managed execution. */
export function createNativeCodexHostFactory(input: {
  stateRoot: string
  leaseRoot: string
  context(selection: NativeRuntimeSelection, registration: ExecutionNodeRegistration, signal: AbortSignal): Promise<NativeCodexLocalContext>
}): NativeTaskHostFactory {
  return async (registration, signal) => {
    if (!registration.nativeIdentity || !['win32', 'darwin'].includes(process.platform)) throw new Error('Native desktop platform unavailable.')
    privateDirectory(input.stateRoot); await mkdir(input.leaseRoot, { recursive: true, mode: 0o700 })
    const db = new DatabaseSync(join(input.stateRoot, 'journal.sqlite')), journal = new NativeCodexJournal(db)
    const installation = new CodexNativeInstallation(), lifetime = new AbortController()
    const combined = AbortSignal.any([signal, lifetime.signal])
    const selections = new Map<string, NativeRuntimeSelection>()
    const processes = new Set<{ stop(): Promise<void> }>()
    const key = (agent: string, session: string) => JSON.stringify([agent, session])
    const binding = async (selection: NativeRuntimeSelection): Promise<NativeCodexDeviceBinding> => {
      combined.throwIfAborted()
      const context = await input.context(selection, registration, combined)
      const native = await installation.inspect(combined), policy = codexNativePolicy(context.readOnly)
      return { ...selection, credentialGeneration: native.credentialGeneration, workspace: context.workspace, workspaceRef: context.workspaceRef,
        permissionMode: context.readOnly ? 'read-only' : 'workspace-write', runtimeVersion: native.runtimeVersion, binaryDigest: native.binaryDigest,
        permissionProfileId: policy.id, permissionProfileDigest: createHash('sha256').update(JSON.stringify([policy.digest, native.configurationDigest])).digest('hex'),
        nativeModelId: native.nativeModelId, instructions: context.instructions, enabled: true }
    }
    const host = new NativeCodexHost({ identity: { organizationId: registration.nativeIdentity.organizationId, ownerUserId: registration.nativeIdentity.ownerUserId, nodeId: registration.nodeId, nodeEpoch: registration.epoch }, publicKey: registration.publicKey, journal,
      // Every task supplies its scoped local approval service through NativeTaskPeer.
      approvals: new LocalRuntimeApprovals('unscoped-native-host'),
      binding: async grant => {
        const selection = selections.get(key(grant.agentId, grant.systemSessionId))
        if (!selection || selection.connectionId !== grant.connectionId || selection.bindingRevision !== grant.bindingRevision) throw new Error('Native task preparation expired.')
        return binding(selection)
      },
      launch: async (current, _grant, launchSignal) => {
        const native = await installation.inspect(launchSignal)
        if (native.binaryDigest !== current.binaryDigest || native.runtimeVersion !== current.runtimeVersion) throw new Error('Codex installation changed.')
        const root = await realpath(await mkdtemp(join(process.platform === 'darwin' ? '/private/tmp' : tmpdir(), 'ax-run-')))
        privateDirectory(root)
        let lease: string | undefined, child: Awaited<ReturnType<typeof launchCodexNativeProcess>> | undefined
        try {
          lease = await acquireRunLease(input.leaseRoot, `directory:${current.workspace}`, root)
          await writeFile(join(root, 'launch.json'), JSON.stringify({ kind: 'personal-native-codex' }), { mode: 0o600, flag: 'wx' })
          child = await launchCodexNativeProcess({ executable: native.executable, cwd: installation.cwd, env: installation.env, readOnly: current.permissionMode === 'read-only', timeoutMs: 30 * 60_000 }, AbortSignal.any([combined, launchSignal]))
          let cleanup: Promise<void> | undefined
          const stopped = () => cleanup ??= (async () => { await child!.stop(); await releaseRunLease(lease!, root); await rm(root, { recursive: true, force: true }); processes.delete(owned) })()
          const owned = { ...child, stop: stopped }
          processes.add(owned)
          void child.exited.then(stopped, () => undefined).catch(() => undefined)
          return owned
        } catch (error) {
          if (child) await child.stop()
          if (lease) await releaseRunLease(lease, root)
          await rm(root, { recursive: true, force: true }); throw error
        }
      },
    })
    let closing: Promise<void> | undefined
    return {
      prepare: async (selection, requestSignal) => {
        requestSignal.throwIfAborted()
        const current = await binding(selection)
        requestSignal.throwIfAborted()
        if (!selections.has(key(selection.agentId, selection.sessionId)) && selections.size >= 128) throw new Error('Too many native conversations in this login.')
        selections.set(key(selection.agentId, selection.sessionId), structuredClone(selection))
        const { credentialGeneration, runtimeVersion, binaryDigest, permissionProfileId, permissionProfileDigest, nativeModelId } = current
        return { credentialGeneration, runtimeVersion, binaryDigest, permissionProfileId, permissionProfileDigest, nativeModelId, instructionsDigest: nativeRuntimeInstructionsDigest(current.instructions) }
      },
      start: request => host.start(request),
      outcome: id => journal.state(id) as NativeTaskOutcome | undefined,
      // Native-mode crash recovery retains uncertainty and locks; never resumes or replays a process.
      recoverStopped: async () => { journal.recoverDisconnectedProcesses() },
      close: () => closing ??= (async () => { lifetime.abort(); await host.close(); await Promise.all([...processes].map(child => child.stop())); db.close() })(),
    }
  }
}
