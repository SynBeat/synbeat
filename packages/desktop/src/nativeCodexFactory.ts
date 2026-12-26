import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { NativeToolError, type ExecutionNodeRegistration, type NativeRuntimeSelection, type NativeToolKind } from '@synbeat/types'
import { nativeRuntimeInstructionsDigest } from '@synbeat/security'
import { NativeCodexHost, NativeCodexJournal, type NativeCodexDeviceBinding, type NativeHostDiagnostic } from '../../runtime-executor/src/native-codex.js'
import { privateDirectory, LocalDataError } from './privateStore.js'
import { acquireRunLease, releaseRunLease } from './runLease.js'
import { ClaudeInstallation, CLAUDE_POLICY, claudeRunner } from './claudeNative.js'
import { CodexNativeInstallation } from './codexNativeInstallation.js'
import { codexNativePolicy, launchCodexNativeProcess } from './codexNativeProcess.js'
import type { NativeTaskHostFactory } from './nativeTaskPeer.js'
import type { NativeTaskOutcome } from './nativeTaskReceipts.js'
import { codexWriterBusy } from './nativeHistory.js'
import { LocalRuntimeApprovals } from './localToolApprovals.js'
import { nativeStartupDiagnostic, type StartupStage } from './nativeStartupDiagnostics.js'

const profileDigest = (policy: string, configuration: string) =>
  createHash('sha256').update(JSON.stringify([policy, configuration])).digest('hex')

export interface NativeCodexLocalContext {
  projectGeneration?:number; history?:import('@synbeat/types').NativeHistoryLink; harness?: NativeToolKind
  workspace: string; workspaceRef: string; readOnly: boolean; instructions: string
  unattended?:{sandbox:'workspace'|'full';credentialGeneration:number;configurationDigest:string}
}
/** Device-local tool connections share checks and recovery. CLI launch protocols stay adapter-specific. */
export function createNativeCodexHostFactory(input: {
  isForeground?():boolean
  onDiagnostic?(code:string):void
  /** Watchdog, launch and outcome facts of every run, for the device log. */
  onHostDiagnostic?(event:NativeHostDiagnostic):void
  generation?:import('./nativeAccounts.js').AccountGeneration
  installations?:import('./nativeHistory.js').NativeHistoryReader['installations']
  historyStarted?(agent:string,session:string,id:string):void
  stateRoot: string
  leaseRoot: string
  nativeProxy?(kind?:NativeToolKind):Promise<string|undefined>
  localContext(selection:NativeRuntimeSelection,registration:ExecutionNodeRegistration,harness:NativeToolKind):NativeCodexLocalContext
  context(selection: NativeRuntimeSelection, registration: ExecutionNodeRegistration, signal: AbortSignal): Promise<NativeCodexLocalContext>
}): NativeTaskHostFactory {
  return async (registration, signal) => {
    if (!registration.nativeIdentity || !['win32', 'darwin'].includes(process.platform)) throw new Error('Native desktop platform unavailable.')
    privateDirectory(input.stateRoot); await mkdir(input.leaseRoot, { recursive: true, mode: 0o700 })
    const identity=registration.nativeIdentity
    const db = new DatabaseSync(join(input.stateRoot, 'journal.sqlite')), journal = new NativeCodexJournal(db)
    const installations=input.installations??{
      codex:new CodexNativeInstallation(input.generation),
      'claude-code':new ClaudeInstallation(input.generation),
    }
    const {codex:installation,'claude-code':claude}=installations
    const lifetime=new AbortController()
    const combined = AbortSignal.any([signal, lifetime.signal])
    const selections = new Map<string, NativeRuntimeSelection>()
    const processes = new Set<{ stop(): Promise<void> }>()
    const key = (agent: string, session: string) => JSON.stringify([agent, session])
    // Share only in-flight installation checks. Revalidate the workspace and grant on every call.
    type Inspection=Awaited<ReturnType<(typeof installations)[NativeToolKind]['inspect']>>
    const pending = new Map<string,Promise<Inspection>>()
    const running = new Set<string>()
    const inspect = (kind:NativeToolKind, active:boolean) => {
      const name=kind+(active?':active':':fresh')
      const existing=pending.get(name)
      if(existing)return existing
      const check=(async()=>{
        const adapter=installations[kind]
        if(!active&&input.nativeProxy){
          const proxy=await input.nativeProxy(kind).catch(()=>undefined)
          combined.throwIfAborted()
          adapter.proxy=proxy
        }
        return adapter.inspect(combined,active)
      })().finally(()=>pending.delete(name))
      pending.set(name,check)
      return check
    }
    const binding = async (selection: NativeRuntimeSelection, signal=combined, verifiedHarness?:NativeToolKind): Promise<NativeCodexDeviceBinding> => {
      signal.throwIfAborted()
      const context = verifiedHarness ? input.localContext(selection, registration, verifiedHarness) : await input.context(selection, registration, signal)
      signal.throwIfAborted()
      const native = await inspect(context.harness??'codex',running.has(key(selection.agentId,selection.sessionId)))
      signal.throwIfAborted()
      if(context.harness!=='claude-code'&&!context.readOnly&&context.unattended?.sandbox!=='full'&&'needsWindowsSetup' in native&&native.needsWindowsSetup)
        throw new NativeToolError('codex','windows-setup')
      return localBinding(selection,context,native)
    }
    function localBinding(selection:NativeRuntimeSelection,context:NativeCodexLocalContext,native:Awaited<ReturnType<typeof inspect>>):NativeCodexDeviceBinding{
      const isClaude=context.harness==='claude-code'
      if(context.projectGeneration!==undefined&&context.projectGeneration!==native.credentialGeneration)throw new LocalDataError(409,'工具账号已变化，请重新选择执行环境。')
      if(context.history&&context.history.credentialGeneration!==native.credentialGeneration)throw new LocalDataError(409,'本机工具账号已变化。请切回原账号，或新建聊天后重新选择本机会话。')
      const consent=context.unattended,unattended=consent?.sandbox
      if(consent&&(context.readOnly||consent.credentialGeneration!==native.credentialGeneration||consent.configurationDigest!==native.configurationDigest
        ||unattended!==(isClaude?'full':'unattendedSandbox' in native?native.unattendedSandbox:undefined)))
        throw new LocalDataError(409,'本机工具或权限已变化，请关闭无人值守后重新确认。')
      // Retain the journal's conversation ID. A different policy digest forces
      // a fresh signed preparation and retires the previous resident process.
      const policy = isClaude ? {id:CLAUDE_POLICY,digest:unattended?CLAUDE_POLICY+'-unattended-v1':CLAUDE_POLICY} : codexNativePolicy(context.readOnly,unattended)
      return { ...selection, history:context.history, launchEnvironment:installations[context.harness??'codex'].launchEnvironment,
        harness:context.harness, credentialGeneration: native.credentialGeneration, workspace: context.workspace, workspaceRef: context.workspaceRef,
        permissionMode: context.readOnly ? 'read-only' : 'workspace-write', unattended, runtimeVersion: native.runtimeVersion, binaryDigest: native.binaryDigest,
        permissionProfileId: policy.id, permissionProfileDigest: profileDigest(policy.digest, native.configurationDigest),
        nativeModelId: native.nativeModelId, instructions: context.instructions, enabled: true, ...('stale' in native&&native.stale===true?{stale:true as const}:{}) }
    }
    const host = new NativeCodexHost({ identity: { organizationId: registration.nativeIdentity.organizationId, ownerUserId: registration.nativeIdentity.ownerUserId, nodeId: registration.nodeId, nodeEpoch: registration.epoch }, publicKey: registration.publicKey, journal,
      // Every task supplies its scoped local approval service through NativeTaskPeer.
      historyStarted:input.historyStarted,
      // Desktop focus does not describe activity on a phone or in a browser.
      idleMs:5 * 60_000,
      validateIdle:async(grant,workspace)=>{
        const selection=selections.get(key(grant.agentId,grant.systemSessionId))
        if(!selection||selection.connectionId!==grant.connectionId||selection.bindingRevision!==grant.bindingRevision)return false
        const context=await input.context(selection,registration,AbortSignal.any([combined,AbortSignal.timeout(7000)]))
        return context.workspace===workspace&&context.workspaceRef===grant.workspaceRef&&context.readOnly===(grant.permissionMode==='read-only')
          && (context.harness??'codex')===grant.harness&&nativeRuntimeInstructionsDigest(context.instructions)===grant.instructionsDigest
      },
      claude: claudeRunner(claude,input.leaseRoot,input.onDiagnostic),
      onDiagnostic: input.onHostDiagnostic,
      // The Codex sandbox below is SynBeat's own, so its owner may let one run go beyond it.
      ownerMayExpandSandbox: true,
      approvals: new LocalRuntimeApprovals('unscoped-native-host'),
      binding: async (grant,runSignal) => {
        const selection = selections.get(key(grant.agentId, grant.systemSessionId))
        if (!selection || selection.connectionId !== grant.connectionId || selection.bindingRevision !== grant.bindingRevision) throw new Error('Native task preparation expired.')
        return binding(selection,AbortSignal.any([combined,runSignal]),grant.harness)
      },
      launch: async (current, _grant, launchSignal) => {
        if (_grant.harness !== 'codex') throw Error('Wrong native runtime')
        const launchedAt = performance.now()
        const report = (stage:StartupStage,outcome:'ready'|'failed',error?:unknown) => input.onHostDiagnostic?.({ type:'launch', runId:_grant.runId, harness:'codex', stage, outcome,
          code:error===undefined?'ok':nativeStartupDiagnostic('codex',stage,error).split('/').at(-1)!, durationMs:Math.round(performance.now()-launchedAt) })
        const root = await realpath(await mkdtemp(join(process.platform === 'darwin' ? '/private/tmp' : tmpdir(), 'ax-run-')))
        let lease: string | undefined, child: Awaited<ReturnType<typeof launchCodexNativeProcess>> | undefined
        // Securing the run folder is part of the launch: when it fails, the folder goes with it.
        let stage:StartupStage='storage'
        try {
          privateDirectory(root)
          stage='lease'
          lease = await acquireRunLease(input.leaseRoot, `directory:${current.workspace}`, root)
          stage='manifest'
          await writeFile(join(root, 'launch.json'), JSON.stringify({ kind: 'personal-native-codex' }), { mode: 0o600, flag: 'wx' })
          // A running turn may finish on its pinned installation. A new process needs
          // a fresh discovery after lease acquisition and the exact authorized configuration.
          stage='inspection'
          const native = await installation.inspect(launchSignal)
          const readOnly = current.permissionMode === 'read-only'
          const policy = codexNativePolicy(readOnly,current.unattended)
          if (current.stale || native.stale || native.binaryDigest !== current.binaryDigest ||
              native.runtimeVersion !== current.runtimeVersion || native.credentialGeneration !== current.credentialGeneration ||
              native.nativeModelId !== current.nativeModelId || policy.id !== current.permissionProfileId ||
              profileDigest(policy.digest, native.configurationDigest) !== current.permissionProfileDigest ||
              (current.unattended&&current.unattended!==native.unattendedSandbox)||
              (!readOnly && current.unattended!=='full'&&native.needsWindowsSetup)) throw new Error('Codex installation changed.')
          if(installation.launchEnvironment!==current.launchEnvironment)throw new Error('Codex proxy changed.')
          stage='process'
          child = await launchCodexNativeProcess({ executable: native.executable, cwd: installation.cwd, env: installation.env, readOnly, unattended:current.unattended, timeoutMs: 30 * 60_000 }, AbortSignal.any([combined, launchSignal]))
          let cleanup: Promise<void> | undefined
          const stopped = () => cleanup ??= (async () => { await child!.stop(); await releaseRunLease(lease!, root); await rm(root, { recursive: true, force: true }); processes.delete(owned) })()
          const owned = { ...child, stop: stopped }
          processes.add(owned)
          void child.exited.then(stopped, () => undefined).catch(() => undefined)
          report(stage,'ready')
          return owned
        } catch (error) {
          if(!combined.aborted&&!launchSignal.aborted){input.onDiagnostic?.(nativeStartupDiagnostic('codex',stage,error));report(stage,'failed',error)}
          // Cleanup is best effort. It must not replace the failure that brought us here,
          // and what cannot be confirmed stopped or released stays recorded on purpose.
          try {
            if (child) await child.stop()
            if (lease) await releaseRunLease(lease, root)
            await rm(root, { recursive: true, force: true })
          } catch { /* The next launch on this folder reclaims or refuses what is left. */ }
          throw error
        }
      },
    })
    function configuration(current:NativeCodexDeviceBinding){
      const { credentialGeneration, runtimeVersion, binaryDigest, permissionProfileId, permissionProfileDigest, nativeModelId } = current
      return {credentialGeneration,runtimeVersion,binaryDigest,permissionProfileId,permissionProfileDigest,nativeModelId,instructionsDigest:nativeRuntimeInstructionsDigest(current.instructions)}
    }
    function conversationScope(selection:NativeRuntimeSelection,current:NativeCodexDeviceBinding,harness:NativeToolKind){
      return {version:1 as const,kind:'native-runtime' as const,organizationId:identity.organizationId,
        ownerUserId:identity.ownerUserId,nodeId:registration.nodeId,agentId:selection.agentId,
        systemSessionId:selection.sessionId,connectionId:selection.connectionId,bindingRevision:selection.bindingRevision,
        workspaceRef:current.workspaceRef,harness,permissionMode:current.permissionMode,...configuration(current)}
    }
    let closing: Promise<void> | undefined
    host.setForeground(input.isForeground?.()??true)
    return {
      setForeground:foreground=>host.setForeground(foreground),
      holdsCodexWriter:id=>host.holdsCodexWriter(id),
      warm: async (selection,verifiedHarness) => {
        const current=await binding(selection,combined,verifiedHarness)
        return {harness:current.harness??'codex',configuration:configuration(current)}
      },
      prepare: async (selection, requestSignal, verifiedHarness) => {
        requestSignal.throwIfAborted()
        const current = await binding(selection,AbortSignal.any([combined,requestSignal]),verifiedHarness)
        requestSignal.throwIfAborted()
        const scope=conversationScope(selection,current,current.harness??'codex')
        if(!journal.matchesConversation(scope,current.workspace))
          throw new LocalDataError(409,'账号、权限或运行配置与此会话不一致。请恢复原设置或新建聊天。')
        // Before publishing or creating a Hub task. Keep renewal and our parked worker out of this check.
        if(scope.harness==='codex'&&!running.has(key(selection.agentId,selection.sessionId))){
          const target=journal.handoff(scope,current.workspace)?.ref.id??(current.history?.mode==='resume'?current.history.id:undefined)
          if(target&&!host.holdsCodexWriter(target)&&await codexWriterBusy(installation.env.CODEX_HOME,target,requestSignal)===true)
            throw new LocalDataError(409,'Codex 仍持有此会话的写入权。')
        }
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
      reconnectCandidate:(selection,native,known)=>{
        const context=input.localContext(selection,registration,'codex')
        const link=context.history
        if(link&&link.credentialGeneration!==native.credentialGeneration&&known.includes(link.credentialGeneration))return
        // The history generation is the only stale field allowed here. Verify
        // today's project, binding and permissions before looking up the journal.
        const current=localBinding(selection,{...context,history:undefined},native)
        const scope=conversationScope(selection,current,'codex')
        const candidate=journal.reconnectCandidate(scope,current.workspace,known)
        if(candidate&&link&&candidate.id!==(link.activeId??link.id))return
        // The journal and history links live in different databases. A crash
        // after updating the journal can leave just the old link to confirm.
        // A resumed original may also have no journal until its first turn.
        if(!candidate&&link&&link.credentialGeneration!==native.credentialGeneration&&known.includes(native.credentialGeneration)
          &&journal.matchesConversation(scope,current.workspace)){
          const saved=journal.handoff(scope,current.workspace)
          const id=link.activeId??link.id
          if(saved?saved.ref.id===id:link.mode==='resume'&&!link.activeId){
            return {id,previous:saved?.key??'',commit:()=>journal.matchesConversation(scope,current.workspace)
              &&journal.handoff(scope,current.workspace)?.ref.id===saved?.ref.id}
          }
        }
        return candidate
      },
      transcriptId:(selection,harness,native)=>{
        const current=localBinding(selection,input.localContext(selection,registration,harness),native)
        const saved=journal.handoff(conversationScope(selection,current,harness),current.workspace)
        // Older Claude launchers kept transcripts under a disposable launcher cwd.
        if(harness==='claude-code'&&!saved?.ref.metadata?.projectScoped)return
        return saved?.ref.id
      },
      handoff: async (selection,harness,requestSignal)=>{
        const live=AbortSignal.any([combined,requestSignal])
        const current=await binding(selection,live,harness)
        live.throwIfAborted()
        if(running.has(key(selection.agentId,selection.sessionId)))return
        const saved=journal.handoff(conversationScope(selection,current,harness),current.workspace)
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
      // Still running, not recorded, or recorded with its stop unconfirmed: the work may go on.
      quarantined: id => { const state = journal.state(id); return state === undefined || state === 'running' || state === 'unknown' && journal.unconfirmedStop(id) },
      // Native-mode crash recovery retains uncertainty and locks; never resumes or replays a process.
      recoverStopped: async () => { journal.recoverDisconnectedProcesses() },
      close: () => closing ??= (async () => { lifetime.abort(); await host.close(); await Promise.all([...processes].map(child => child.stop())); db.close() })(),
    }
  }
}
