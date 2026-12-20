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
import { ClaudeInstallation, CLAUDE_POLICY, claudeRunner } from './claudeNative.js'
import { CodexNativeInstallation } from './codexNativeInstallation.js'
import { codexNativePolicy, launchCodexNativeProcess } from './codexNativeProcess.js'
import type { NativeTaskHostFactory } from './nativeTaskPeer.js'
import type { NativeTaskOutcome } from './nativeTaskReceipts.js'
import { LocalRuntimeApprovals } from './localToolApprovals.js'

export interface NativeCodexLocalContext { projectGeneration?:number; history?:import('@synbeat/types').NativeHistoryLink; harness?: 'codex' | 'claude-code'; workspace: string; workspaceRef: string; readOnly: boolean; instructions: string }
/** Main-process composition for a personally authorized native Codex account, distinct from managed execution. */
export function createNativeCodexHostFactory(input: {
  historyStarted?(agent:string,session:string,id:string):void
  stateRoot: string
  leaseRoot: string
  nativeProxy?():Promise<string|undefined>
  localContext(selection:NativeRuntimeSelection,registration:ExecutionNodeRegistration,harness:'codex'|'claude-code'):NativeCodexLocalContext
  context(selection: NativeRuntimeSelection, registration: ExecutionNodeRegistration, signal: AbortSignal): Promise<NativeCodexLocalContext>
}): NativeTaskHostFactory {
  return async (registration, signal) => {
    if (!registration.nativeIdentity || !['win32', 'darwin'].includes(process.platform)) throw new Error('Native desktop platform unavailable.')
    privateDirectory(input.stateRoot); await mkdir(input.leaseRoot, { recursive: true, mode: 0o700 })
    const identity=registration.nativeIdentity
    const db = new DatabaseSync(join(input.stateRoot, 'journal.sqlite')), journal = new NativeCodexJournal(db)
    const claude = new ClaudeInstallation(), installation = new CodexNativeInstallation(), lifetime = new AbortController()
    const baseEnvironment = {...installation.env}
    const combined = AbortSignal.any([signal, lifetime.signal])
    const selections = new Map<string, NativeRuntimeSelection>()
    const processes = new Set<{ stop(): Promise<void> }>()
    const key = (agent: string, session: string) => JSON.stringify([agent, session])
    // Share only in-flight installation checks. Revalidate the workspace and grant on every call.
    const pending = new Map<string, Promise<Awaited<ReturnType<typeof installation.inspect | typeof claude.inspect>>>>()
    const running = new Set<string>()
    const inspect = (isClaude:boolean, active:boolean) => {
      const name=isClaude?(active?'claude-active':'claude-code'):active?'codex-active':'codex'
      const existing=pending.get(name)
      if(existing)return existing
      const check=(async()=>{
        if(!isClaude&&!active&&input.nativeProxy){
          const value=await input.nativeProxy().catch(()=>undefined)
          if(value) {
            installation.env.HTTPS_PROXY=value
            if(!baseEnvironment.NO_PROXY&&!baseEnvironment.no_proxy) installation.env.NO_PROXY='localhost,127.0.0.1,::1'
          } else {
            if(!baseEnvironment.HTTPS_PROXY) delete installation.env.HTTPS_PROXY
            if(!baseEnvironment.NO_PROXY) delete installation.env.NO_PROXY
          }
        }
        return isClaude ? claude.inspect(combined,active) : installation.inspect(combined,active)
      })().finally(()=>pending.delete(name))
      pending.set(name,check)
      return check
    }
    const binding = async (selection: NativeRuntimeSelection, signal=combined, verifiedHarness?:'codex'|'claude-code'): Promise<NativeCodexDeviceBinding> => {
      signal.throwIfAborted()
      const context = verifiedHarness ? input.localContext(selection, registration, verifiedHarness) : await input.context(selection, registration, signal)
      signal.throwIfAborted()
      const isClaude = context.harness === 'claude-code'
      const native = await inspect(isClaude,running.has(key(selection.agentId,selection.sessionId)))
      if(context.projectGeneration!==undefined&&context.projectGeneration!==native.credentialGeneration)throw Error('Native project account changed.')
      if(context.history&&context.history.credentialGeneration!==native.credentialGeneration)throw Error('Native account changed.')
      const policy = isClaude ? {id:CLAUDE_POLICY,digest:CLAUDE_POLICY} : codexNativePolicy(context.readOnly)
      return { ...selection, history:context.history, launchEnvironment:isClaude?undefined:createHash('sha256').update(installation.env.HTTPS_PROXY??'').digest('hex'),
        harness:context.harness, credentialGeneration: native.credentialGeneration, workspace: context.workspace, workspaceRef: context.workspaceRef,
        permissionMode: context.readOnly ? 'read-only' : 'workspace-write', runtimeVersion: native.runtimeVersion, binaryDigest: native.binaryDigest,
        permissionProfileId: policy.id, permissionProfileDigest: createHash('sha256').update(JSON.stringify([policy.digest, native.configurationDigest])).digest('hex'),
        nativeModelId: native.nativeModelId, instructions: context.instructions, enabled: true }
    }
    const host = new NativeCodexHost({ identity: { organizationId: registration.nativeIdentity.organizationId, ownerUserId: registration.nativeIdentity.ownerUserId, nodeId: registration.nodeId, nodeEpoch: registration.epoch }, publicKey: registration.publicKey, journal,
      // Every task supplies its scoped local approval service through NativeTaskPeer.
      historyStarted:input.historyStarted,
      idleMs:300_000,
      validateIdle:async(grant,workspace)=>{
        const selection=selections.get(key(grant.agentId,grant.systemSessionId))
        if(!selection||selection.connectionId!==grant.connectionId||selection.bindingRevision!==grant.bindingRevision)return false
        const context=await input.context(selection,registration,AbortSignal.any([combined,AbortSignal.timeout(7000)]))
        return context.workspace===workspace&&context.workspaceRef===grant.workspaceRef&&context.readOnly===(grant.permissionMode==='read-only')
          && (context.harness??'codex')===grant.harness&&nativeRuntimeInstructionsDigest(context.instructions)===grant.instructionsDigest
      },
      claude: claudeRunner(claude,input.leaseRoot),
      approvals: new LocalRuntimeApprovals('unscoped-native-host'),
      binding: async (grant,runSignal) => {
        const selection = selections.get(key(grant.agentId, grant.systemSessionId))
        if (!selection || selection.connectionId !== grant.connectionId || selection.bindingRevision !== grant.bindingRevision) throw new Error('Native task preparation expired.')
        return binding(selection,AbortSignal.any([combined,runSignal]),grant.harness)
      },
      launch: async (current, _grant, launchSignal) => {
        if (_grant.harness !== 'codex') throw Error('Wrong native runtime')
        const native = await installation.inspect(launchSignal,true)
        if (native.binaryDigest !== current.binaryDigest || native.runtimeVersion !== current.runtimeVersion || native.credentialGeneration !== current.credentialGeneration || native.nativeModelId !== current.nativeModelId) throw new Error('Codex installation changed.')
        if(createHash('sha256').update(installation.env.HTTPS_PROXY??'').digest('hex')!==current.launchEnvironment)throw new Error('Codex proxy changed.')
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
    function configuration(current:NativeCodexDeviceBinding){
      const { credentialGeneration, runtimeVersion, binaryDigest, permissionProfileId, permissionProfileDigest, nativeModelId } = current
      return {credentialGeneration,runtimeVersion,binaryDigest,permissionProfileId,permissionProfileDigest,nativeModelId,instructionsDigest:nativeRuntimeInstructionsDigest(current.instructions)}
    }
    let closing: Promise<void> | undefined
    return {
      warm: async selection => {
        const current=await binding(selection)
        return {harness:current.harness??'codex',configuration:configuration(current)}
      },
      prepare: async (selection, requestSignal, verifiedHarness) => {
        requestSignal.throwIfAborted()
        const current = await binding(selection,AbortSignal.any([combined,requestSignal]),verifiedHarness)
        requestSignal.throwIfAborted()
        if (!selections.has(key(selection.agentId, selection.sessionId)) && selections.size >= 128) throw new Error('Too many native conversations in this login.')
        selections.set(key(selection.agentId, selection.sessionId), structuredClone(selection))
        return configuration(current)
      },
      start: request => {
        const {agentId,systemSessionId}=request.grant.payload
        const scope=key(agentId,systemSessionId)
        if(running.has(scope))throw Error('Native session is already running.')
        running.add(scope)
        const release=()=>{running.delete(scope)}
        try{
          const run=host.start(request)
          void run.result.then(release,release)
          return run
        }catch(error){release();throw error}
      },
      releaseReviewed: id => journal.releaseReviewed(id),
      handoff: async (selection,harness,requestSignal)=>{
        const live=AbortSignal.any([combined,requestSignal])
        const current=await binding(selection,live,harness)
        live.throwIfAborted()
        if(running.has(key(selection.agentId,selection.sessionId)))return
        const saved=journal.handoff({version:1,kind:'native-runtime',organizationId:identity.organizationId,
          ownerUserId:identity.ownerUserId,nodeId:registration.nodeId,agentId:selection.agentId,
          systemSessionId:selection.sessionId,connectionId:selection.connectionId,bindingRevision:selection.bindingRevision,
          workspaceRef:current.workspaceRef,harness,permissionMode:current.permissionMode,...configuration(current)},current.workspace)
        const link=current.history
        if(!saved)return link?.mode==='resume'&&!link.activeId?{id:link.id}:undefined
        if(link&&(link.activeId!==saved.ref.id||link.mode==='resume'&&link.id!==saved.ref.id))return
        const released=await host.releaseForHandoff(saved.key)
        live.throwIfAborted()
        if(!released)return {blocked:true as const}
        if(running.has(key(selection.agentId,selection.sessionId)))return
        return {id:saved.ref.id,legacy:harness==='claude-code'&&!link&&!saved.ref.metadata?.projectScoped}
      },
      // Compare only IDs seen in the selected folder. Never expose the journal to the renderer.
      knownSessionIds: ids=>{
        const rows=db.prepare(`SELECT json_extract(reference_json,'$.id') AS id FROM native_codex_sessions
          WHERE json_extract(reference_json,'$.id') IN (SELECT value FROM json_each(?))`).all(JSON.stringify(ids))
        return new Set(rows.map(r=>String(r.id)))
      },
      outcome: id => journal.state(id) as NativeTaskOutcome | undefined,
      // Native-mode crash recovery retains uncertainty and locks; never resumes or replays a process.
      recoverStopped: async () => { journal.recoverDisconnectedProcesses() },
      close: () => closing ??= (async () => { lifetime.abort(); await host.close(); await Promise.all([...processes].map(child => child.stop())); db.close() })(),
    }
  }
}
