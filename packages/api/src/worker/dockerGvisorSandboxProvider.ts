import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { isAbsolute } from 'node:path'
import { isIP } from 'node:net'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import type { ExecutorCommand, ExecutorEvent } from '@synbeat/types'
import { encodeRunGrantCapability } from '@synbeat/security'
import { CloudToolPipe } from './cloudToolPipe.js'
import type {
  SandboxExit,
  SandboxHandle,
  SandboxLaunchSpec,
  SandboxProtocolChannel,
  SandboxProvider,
  SandboxProviderDescriptor,
} from './sandboxProvider.js'
import { SANDBOX_EXECUTOR_ENTRYPOINT, SANDBOX_TOOL_WORKER, SandboxPreflightFailed, validateSandboxLaunchSpec } from './sandboxProvider.js'

const execFileAsync = promisify(execFile)
const BACKEND_REF_PREFIX = 'docker-gvisor:'
const GATEWAY_CA_DESTINATION = '/opt/synbeat/certs/gateway-ca.pem'

export interface DockerCommandRunner {
  run(args: string[]): Promise<string>
  attach?(backendRef: string): ChildProcessWithoutNullStreams
}

export interface WorkspaceQuotaRunner {
  ensure(command: string, workspace: string, limitMb: number, runId: string): Promise<void>
}

interface BackendIdentity {
  containerId?: string
  networkName?: string
  recoveryInstance?: string
}

interface DockerInspect {
  Config?: { Image?: string; User?: string; Entrypoint?: string[] | null; Cmd?: string[] | null; WorkingDir?: string; Labels?: Record<string, string>; Env?: string[] }
  HostConfig?: {
    Runtime?: string
    ReadonlyRootfs?: boolean
    Privileged?: boolean
    CapAdd?: string[] | null
    CapDrop?: string[] | null
    GroupAdd?: string[] | null
    SecurityOpt?: string[] | null
    PidsLimit?: number
    Memory?: number
    NanoCpus?: number
    NetworkMode?: string
    ExtraHosts?: string[] | null
    IpcMode?: string
    Devices?: unknown[] | null
    DeviceRequests?: unknown[] | null
    PortBindings?: Record<string, unknown> | null
    Tmpfs?: Record<string, string> | null
  }
  Mounts?: Array<{ Source?: string; Destination?: string; RW?: boolean }>
}

class CliRunner implements DockerCommandRunner {
  async run(args: string[]): Promise<string> {
    const { stdout } = await execFileAsync('docker', args, { windowsHide: true, maxBuffer: 1024 * 1024 })
    return stdout.trim()
  }
  attach(backendRef: string): ChildProcessWithoutNullStreams {
    return spawn('docker', ['attach', '--sig-proxy=false', backendRef], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
  }
}

class CliWorkspaceQuotaRunner implements WorkspaceQuotaRunner {
  async ensure(command: string, workspace: string, limitMb: number, runId: string): Promise<void> {
    if (!isAbsolute(command)) throw new Error('Workspace quota command must be an absolute path.')
    await execFileAsync(command, ['ensure', '--path', workspace, '--limit-mb', String(limitMb), '--run-id', runId], {
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    })
  }
}

class DockerAttachChannel implements SandboxProtocolChannel {
  private readonly queued: ExecutorEvent[] = []
  private readonly waiters: Array<(value: IteratorResult<ExecutorEvent>) => void> = []
  private ended = false
  readonly events: AsyncIterable<ExecutorEvent> = { [Symbol.asyncIterator]: () => ({ next: () => this.next() }) }
  constructor(private readonly child: ChildProcessWithoutNullStreams) {
    // Harness diagnostics are not protocol events; drain stderr so a warm
    // container cannot eventually deadlock on a full attach pipe.
    child.stderr.resume()
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity, terminal: false })
    lines.on('line', (line) => {
      let event: ExecutorEvent
      try { event = JSON.parse(line) as ExecutorEvent } catch { this.fail(`Executor emitted invalid JSON: ${line.slice(0, 200)}`); return }
      const waiter = this.waiters.shift()
      if (waiter) waiter({ done: false, value: event }); else this.queued.push(event)
    })
    child.once('error', (error) => this.fail(error.message))
    child.once('close', () => this.end())
  }
  async send(command: ExecutorCommand): Promise<void> {
    if (this.ended || !this.child.stdin.writable) throw new Error('Docker attach channel is closed.')
    await new Promise<void>((resolve, reject) => this.child.stdin.write(`${JSON.stringify(command)}\n`, (error) => error ? reject(error) : resolve()))
  }
  async close(): Promise<void> { this.child.stdin.end(); this.child.kill(); this.end() }
  private next(): Promise<IteratorResult<ExecutorEvent>> {
    const event = this.queued.shift()
    if (event) return Promise.resolve({ done: false, value: event })
    if (this.ended) return Promise.resolve({ done: true, value: undefined })
    return new Promise((resolve) => this.waiters.push(resolve))
  }
  private fail(message: string): void { this.queued.push({ type: 'fatal', code: 'docker_attach_error', message }); this.end(false) }
  private end(flush = true): void { if (this.ended) return; this.ended = true; if (flush) while (this.waiters.length) this.waiters.shift()!({ done: true, value: undefined }); else { const waiter = this.waiters.shift(); const event = this.queued.shift(); if (waiter && event) waiter({ done: false, value: event }) } }
}

export interface DockerGvisorProviderOptions {
  runner?: DockerCommandRunner
  quotaRunner?: WorkspaceQuotaRunner
  runtime?: string
  /** Development-only shared internal network fallback. */
  modelNetwork?: string
  /** Production gateway connected to a fresh internal network for each Run. */
  gatewayContainer?: string
  gatewayAlias?: string
  gatewayCaCert?: string
  workspaceQuotaCommand?: string
  runGrantPublicKey: string
}

function encodeBackendRef(identity: BackendIdentity): string {
  return `${BACKEND_REF_PREFIX}${Buffer.from(JSON.stringify(identity), 'utf8').toString('base64url')}`
}

function decodeBackendRef(value: string): BackendIdentity {
  if (!value.startsWith(BACKEND_REF_PREFIX)) return { containerId: value }
  try {
    const decoded = JSON.parse(Buffer.from(value.slice(BACKEND_REF_PREFIX.length), 'base64url').toString('utf8')) as BackendIdentity
    if (!decoded.containerId && !decoded.networkName) throw new Error('empty')
    return decoded
  } catch {
    throw new Error('Invalid Docker gVisor backend reference.')
  }
}

function perRunNetworkName(instanceId: string): string {
  const safe = instanceId.toLowerCase().replace(/[^a-z0-9_.-]/g, '-').slice(0, 48)
  return `synbeat-run-${safe || 'unknown'}`
}

function nonEmpty(value: unknown): boolean {
  return Array.isArray(value) ? value.length > 0 : Boolean(value && Object.keys(value as object).length > 0)
}

/** Docker backend hardened with gVisor. It never falls back to runc. */
export class DockerGvisorSandboxProvider implements SandboxProvider {
  readonly kind = 'docker-gvisor'
  private readonly runner: DockerCommandRunner
  private readonly quotaRunner: WorkspaceQuotaRunner
  private runtimeCheck?: Promise<void>

  constructor(private readonly options: DockerGvisorProviderOptions) {
    this.runner = options.runner ?? new CliRunner()
    this.quotaRunner = options.quotaRunner ?? new CliWorkspaceQuotaRunner()
  }

  describe(): SandboxProviderDescriptor {
    return {
      kind: this.kind,
      isolation: 'userspace-kernel',
      perRunNetwork: Boolean(this.options.gatewayContainer),
      postLaunchAttestation: true,
      workspaceQuota: this.options.workspaceQuotaCommand ? 'external' : 'none',
    }
  }

  async launch(instanceId: string, spec: SandboxLaunchSpec, onResource?: (backendRef:string,creationComplete:boolean)=>Promise<void>): Promise<SandboxHandle> {
    const {runtime,hubFileGroup}=await this.preflight(spec).catch(error=>{throw new SandboxPreflightFailed(error)})
    return this.create(instanceId,spec,runtime,hubFileGroup,onResource)
  }

  /** This phase may check quotas and Docker configuration, but never creates a
   * network/container or schedules a later create after it rejects. */
  private async preflight(spec:SandboxLaunchSpec):Promise<{runtime:string;hubFileGroup:number}> {
    const grant = spec.grant.payload
    if (grant.toolExecution) {
      validateSandboxLaunchSpec(spec, { SYNBEAT_RUN_GRANT_PUBLIC_KEY: this.options.runGrantPublicKey, NODE_ENV: 'production' })
      if (!this.options.workspaceQuotaCommand) throw new Error('Cloud tools require a hard workspace disk quota.')
      if (grant.network.egress && (!this.options.gatewayContainer || !isAbsolute(this.options.gatewayCaCert || '')
        || this.options.gatewayAlias !== new URL(grant.network.egress.proxyOrigin).hostname)) {
        throw new Error('Cloud tools egress requires a per-Run gateway and trusted CA.')
      }
    }
    const runtime = this.options.runtime || 'runsc'
    if (!/^runsc(?:[-_.][a-z0-9]+)*$/i.test(runtime)) throw new Error('Only a registered gVisor runsc runtime may execute sandbox Runs.')
    if (this.options.gatewayContainer && grant.network.mode !== 'offline' && !isAbsolute(this.options.gatewayCaCert || '')) {
      throw new Error('Model Gateway CA certificate must be an absolute host path.')
    }
    await this.ensureRuntimeRegistered(runtime)
    if (!this.options.runGrantPublicKey.trim()) throw new Error('RunGrant public key is required by the Executor.')
    // Hub-created uploads use its process group (often mode 0660 under a
    // restrictive umask). Bind mounts preserve that group inside gVisor.
    // Keep the sandbox's primary identity fixed, but grant its mounted files
    // the same group access that the Hub used when writing them.
    const hubFileGroup = process.getgid?.()
    if (hubFileGroup === undefined) throw new Error('Docker gVisor sandbox requires a POSIX Hub file group.')
    if (this.options.workspaceQuotaCommand) {
      await this.quotaRunner.ensure(this.options.workspaceQuotaCommand, spec.workspaceSource, grant.limits.diskMb, grant.runId)
      await this.prepareTeamWorkspace(spec)
    }

    return {runtime,hubFileGroup}
  }

  async prepareTeamWorkspace(spec: SandboxLaunchSpec): Promise<void> {
    const grant = spec.grant.payload
    if (this.options.workspaceQuotaCommand && spec.teamWorkspaceSource && grant.teamWorkspace) {
      await this.quotaRunner.ensure(this.options.workspaceQuotaCommand, spec.teamWorkspaceSource, grant.limits.diskMb, grant.runId)
    }
  }

  private async create(instanceId:string,spec:SandboxLaunchSpec,runtime:string,hubFileGroup:number,onResource?: (backendRef:string,creationComplete:boolean)=>Promise<void>):Promise<SandboxHandle> {
    const grant=spec.grant.payload
    const name = `synbeat-${instanceId}`
    let network = 'none'
    let networkName: string | undefined
    let gatewayHostEntry: string | undefined
    let containerId: string | undefined
    try {
      if (grant.network.mode !== 'offline') {
        if (this.options.gatewayContainer) {
          const candidateNetwork = perRunNetworkName(instanceId)
          await this.runner.run([
            'network', 'create', '--internal', '--label', `synbeat.instance_id=${instanceId}`,
            '--label', 'synbeat.kind=sandbox-run', candidateNetwork,
          ])
          networkName = candidateNetwork
          await onResource?.(encodeBackendRef({networkName}),false)
          const alias = this.options.gatewayAlias?.trim() || 'model-gateway'
          await this.runner.run(['network', 'connect', '--alias', alias, networkName, this.options.gatewayContainer])
          const endpoints = JSON.parse(await this.runner.run([
            'network', 'inspect', '--format', '{{json .Containers}}', networkName,
          ])) as Record<string, { Name?: string; IPv4Address?: string }> | null
          const endpoint = Object.values(endpoints || {}).find((item) => item.Name === this.options.gatewayContainer)
          const address = endpoint?.IPv4Address?.split('/')[0] || ''
          if (isIP(address) !== 4) throw new Error('Model Gateway has no IPv4 address on the Run network.')
          gatewayHostEntry = `${alias}:${address}`
          network = networkName
        } else {
          network = this.options.modelNetwork || ''
          if (!network) throw new Error('A dedicated model-only Docker network is required by this RunGrant.')
          const internal = await this.runner.run(['network', 'inspect', '--format', '{{.Internal}}', network])
          if (internal.trim().toLowerCase() !== 'true') throw new Error('The sandbox model-only Docker network must be configured as internal.')
        }
      }

      const args = [
        'create', '--name', name, '--label', `synbeat.instance_id=${instanceId}`, '--label', `synbeat.run_id=${grant.runId}`,
        '--runtime', runtime, '--read-only', '--user', '65532:65532', '--group-add', String(hubFileGroup), '--cap-drop', 'ALL', '--ipc', 'private',
        '--security-opt', 'no-new-privileges', '--pids-limit', String(grant.limits.pids), '--memory', `${grant.limits.memoryMb}m`,
        '--cpus', String(grant.limits.cpu), '--network', network, '--init', '-i',
        '--tmpfs', '/tmp:rw,noexec,nosuid,nodev,size=268435456',
        '--mount', `type=bind,src=${spec.workspaceSource},dst=/workspace,readonly=${grant.workspace.access === 'read'}`,
        '--env', `SYNBEAT_RUN_GRANT_PUBLIC_KEY=${this.options.runGrantPublicKey.replace(/\n/g, '\\n')}`,
      ]
      if(grant.toolExecution&&Date.parse(grant.expiresAt)<=Date.now())throw new Error('Cloud tool grant expired while preparing the workspace.')
      if (gatewayHostEntry) args.push('--add-host', gatewayHostEntry)
      if (this.options.gatewayContainer && grant.network.mode !== 'offline') {
        args.push('--mount', `type=bind,src=${this.options.gatewayCaCert},dst=${GATEWAY_CA_DESTINATION},readonly=true`)
        args.push('--env', `NODE_EXTRA_CA_CERTS=${GATEWAY_CA_DESTINATION}`)
      }
      if (spec.teamWorkspaceSource) {
        args.push('--mount', `type=bind,src=${spec.teamWorkspaceSource},dst=/team,readonly=${grant.teamWorkspace?.access !== 'write'}`)
      }
      for (const skill of new Map(spec.skillSources.map(s=>[s.sha256,s])).values()) args.push('--mount', `type=bind,src=${skill.source},dst=/opt/synbeat/skills/${skill.sha256},readonly=true`)
      if(spec.workInputSource)args.push('--mount',`type=bind,src=${spec.workInputSource.source},dst=/inputs,readonly=true`)
      if (grant.toolExecution) {
        args.push('--entrypoint', 'node', '--workdir', '/workspace',
          '--env', `SYNBEAT_TOOL_GRANT=${encodeRunGrantCapability(spec.grant)}`,
          '--env', 'NODE_OPTIONS=', '--env', 'NODE_PATH=', '--env', 'PATH=/usr/local/bin:/usr/bin:/bin')
      }
      args.push(spec.image)
      if (grant.toolExecution) args.push(SANDBOX_TOOL_WORKER)
      containerId = (await this.runner.run(args)).trim()
      if (!containerId) throw new Error('Docker create returned an empty container id.')
      await onResource?.(encodeBackendRef({containerId,networkName}),true)
      await this.attestContainer(containerId, instanceId, spec, runtime, network, hubFileGroup, gatewayHostEntry)
      if(grant.toolExecution&&Date.parse(grant.expiresAt)<=Date.now())throw new Error('Cloud tool grant expired before container start.')
      await this.runner.run(['start', containerId])
    } catch (error) {
      await this.cleanup({ containerId, networkName }).catch(() => undefined)
      throw error
    }

    const identity = { containerId, networkName }
    const backendRef = encodeBackendRef(identity)
    let toolsAttached = false
    return {
      backendRef,
      connect: async () => {
        if (grant.toolExecution) throw new Error('A tools-only sandbox cannot attach an Agent Loop.')
        if (!this.runner.attach) throw new Error('Docker runner does not support streaming attach.')
        return new DockerAttachChannel(this.runner.attach(containerId!))
      },
      ...(grant.toolExecution ? { connectTools: async () => {
        if (toolsAttached) throw new Error('Cloud tool containers cannot be reattached or replayed.')
        if (!this.runner.attach) throw new Error('Docker runner does not support streaming attach.')
        toolsAttached = true
        return new CloudToolPipe(this.runner.attach(containerId!), grant.toolExecution!.scope, Date.parse(grant.expiresAt))
      } } : {}),
      wait: async () => {
        const raw = await this.runner.run(['wait', containerId!])
        const exitCode = Number.parseInt(raw, 10)
        return { exitCode: Number.isFinite(exitCode) ? exitCode : 1 } satisfies SandboxExit
      },
    }
  }

  private async lookupContainer(instanceId:string):Promise<string|undefined> {
    return (await this.runner.run(['ps', '-aq', '--no-trunc', '--filter', `label=synbeat.instance_id=${instanceId}`]))
      .split(/\r?\n/).map((value) => value.trim()).find(Boolean)
  }

  async lookup(instanceId: string): Promise<string | null> {
    const containerId=await this.lookupContainer(instanceId)
    const networkName = (await this.runner.run(['network', 'ls', '--format', '{{.Name}}', '--filter', `label=synbeat.instance_id=${instanceId}`]))
      .split(/\r?\n/).map((value) => value.trim()).find(Boolean)
    return containerId || networkName ? encodeBackendRef({ containerId, networkName }) : null
  }

  async cancel(backendRef: string): Promise<void> {
    const { containerId } = decodeBackendRef(backendRef)
    if (containerId) await this.runner.run(['stop', '--time', '10', containerId])
  }
  async recoveryLookup(instanceId:string,previousRef?:string|null):Promise<{backendRef:string|null;creationComplete:boolean}> {
    const current=await this.lookup(instanceId)
    const known=previousRef?decodeBackendRef(previousRef):{}
    const observed=current?decodeBackendRef(current):{}
    const containerId=observed.containerId??known.containerId
    const networkName=observed.networkName??known.networkName
    if(containerId) return {backendRef:encodeBackendRef({containerId,networkName}),creationComplete:true}
    // Each environment creates its dedicated network exactly once, before
    // container creation. Removal fences a late start on that network. Only
    // accept the lossless, instance-specific name from a provider observation.
    if(networkName && /^[a-z0-9-]{1,48}$/.test(instanceId) && networkName===perRunNetworkName(instanceId)) {
      return {backendRef:encodeBackendRef({networkName,recoveryInstance:instanceId}),creationComplete:true}
    }
    return {backendRef:current,creationComplete:false}
  }

  async destroy(backendRef: string): Promise<void> {
    const identity=decodeBackendRef(backendRef)
    const instanceId=identity.recoveryInstance
    if(instanceId) {
      // A container can appear between the initial lookup and network removal.
      // Remove an attached container first, then collect any racing create.
      const removeContainer=async()=>{
        const id=await this.lookupContainer(instanceId)
        if(id) await this.cleanup({containerId:id})
      }
      await removeContainer()
      await this.cleanup(identity)
      await removeContainer()
    } else await this.cleanup(identity)
  }

  private async ensureRuntimeRegistered(runtime: string): Promise<void> {
    this.runtimeCheck ??= (async () => {
      let runtimes: unknown
      try { runtimes = JSON.parse(await this.runner.run(['info', '--format', '{{json .Runtimes}}'])) } catch {
        throw new Error('Unable to verify Docker runtime registry; refusing sandbox execution.')
      }
      if (!runtimes || typeof runtimes !== 'object' || !(runtime in runtimes)) {
        throw new Error(`Docker runtime ${runtime} is not registered; refusing to fall back to runc.`)
      }
    })()
    return this.runtimeCheck
  }

  private async attestContainer(containerId: string, instanceId: string, spec: SandboxLaunchSpec, runtime: string, network: string, hubFileGroup: number, gatewayHostEntry?: string): Promise<void> {
    let inspect: DockerInspect
    try {
      const parsed = JSON.parse(await this.runner.run(['inspect', containerId])) as DockerInspect[]
      inspect = parsed[0]!
    } catch {
      throw new Error('Unable to inspect the created sandbox container.')
    }
    const grant = spec.grant.payload
    const host = inspect?.HostConfig
    const labels = inspect?.Config?.Labels || {}
    const expectedMounts = new Map<string, { source: string; rw: boolean }>([
      ['/workspace', { source: spec.workspaceSource, rw: grant.workspace.access !== 'read' }],
      ...(spec.teamWorkspaceSource ? [['/team', { source: spec.teamWorkspaceSource, rw: grant.teamWorkspace?.access === 'write' }] as const] : []),
      ...(this.options.gatewayContainer && grant.network.mode !== 'offline'
        ? [[GATEWAY_CA_DESTINATION, { source: this.options.gatewayCaCert!, rw: false }] as const] : []),
      ...spec.skillSources.map((skill) => [`/opt/synbeat/skills/${skill.sha256}`, { source: skill.source, rw: false }] as const),
      ...(spec.workInputSource ? [['/inputs',{source:spec.workInputSource.source,rw:false}] as const] : []),
    ])
    const actualMounts = inspect?.Mounts || []
    const capDrop = (host?.CapDrop || []).map((value) => value.toUpperCase())
    const securityOpt = (host?.SecurityOpt || []).map((value) => value.toLowerCase())
    const tmpfs = host?.Tmpfs?.['/tmp'] || ''
    const violations: string[] = []
    if (inspect?.Config?.Image !== spec.image) violations.push('image')
    if (inspect?.Config?.User !== '65532:65532') violations.push('non-root user')
    if (JSON.stringify(host?.GroupAdd || []) !== JSON.stringify([String(hubFileGroup)])) violations.push('Workspace file group')
    if (grant.toolExecution) {
      if (JSON.stringify(inspect?.Config?.Entrypoint) !== JSON.stringify(['node'])
        || JSON.stringify(inspect?.Config?.Cmd) !== JSON.stringify([SANDBOX_TOOL_WORKER])
        || inspect?.Config?.WorkingDir !== '/workspace') violations.push('tools-only entrypoint')
      const env = inspect?.Config?.Env || []
      const expected = [`SYNBEAT_TOOL_GRANT=${encodeRunGrantCapability(spec.grant)}`,
        `SYNBEAT_RUN_GRANT_PUBLIC_KEY=${this.options.runGrantPublicKey.replace(/\n/g, '\\n')}`,
        'NODE_OPTIONS=', 'NODE_PATH=', 'PATH=/usr/local/bin:/usr/bin:/bin']
      const allowed = new Set(['PATH', 'HOME', 'NODE_ENV', 'NODE_VERSION', 'YARN_VERSION', 'NODE_OPTIONS', 'NODE_PATH',
        'SYNBEAT_TOOL_GRANT', 'SYNBEAT_RUN_GRANT_PUBLIC_KEY', 'SYNBEAT_DSH_HOME', 'NARB_DISABLE_NATIVE_CACHE', 'SYNBEAT_DSH_NEW_FILE_MODE', 'SYNBEAT_HERMES_PYTHON'])
      if (grant.network.egress) allowed.add('NODE_EXTRA_CA_CERTS')
      const keys = env.map(value => value.split('=', 1)[0]!)
      if (expected.some(value => !env.includes(value)) || keys.some(key => !allowed.has(key)) || new Set(keys).size !== keys.length) violations.push('tools-only environment')
    } else if (JSON.stringify(inspect?.Config?.Entrypoint || []) !== JSON.stringify(SANDBOX_EXECUTOR_ENTRYPOINT)) violations.push('runtime executor entrypoint')
    if (labels['synbeat.instance_id'] !== instanceId || labels['synbeat.run_id'] !== grant.runId) violations.push('identity labels')
    if (this.options.gatewayContainer && grant.network.mode !== 'offline'
      && !(inspect?.Config?.Env || []).includes(`NODE_EXTRA_CA_CERTS=${GATEWAY_CA_DESTINATION}`)) violations.push('gateway CA trust')
    if (host?.Runtime !== runtime) violations.push('gVisor runtime')
    if (host?.ReadonlyRootfs !== true) violations.push('read-only root filesystem')
    if (host?.Privileged === true) violations.push('privileged mode')
    if (!capDrop.includes('ALL') || nonEmpty(host?.CapAdd)) violations.push('Linux capabilities')
    if (!securityOpt.some((value) => value === 'no-new-privileges' || value === 'no-new-privileges:true')) violations.push('no-new-privileges')
    if (host?.PidsLimit !== grant.limits.pids) violations.push('PID limit')
    if (host?.Memory !== grant.limits.memoryMb * 1024 * 1024) violations.push('memory limit')
    if (host?.NanoCpus !== Math.round(grant.limits.cpu * 1_000_000_000)) violations.push('CPU limit')
    if (host?.NetworkMode !== network) violations.push('network namespace')
    if (gatewayHostEntry && !(host?.ExtraHosts || []).includes(gatewayHostEntry)) violations.push('gateway host mapping')
    if (host?.IpcMode !== 'private') violations.push('IPC namespace')
    if (nonEmpty(host?.Devices) || nonEmpty(host?.DeviceRequests) || nonEmpty(host?.PortBindings)) violations.push('device or port exposure')
    if (!tmpfs.includes('noexec') || !tmpfs.includes('nosuid') || !tmpfs.includes('nodev') || !tmpfs.includes('size=268435456')) violations.push('/tmp mount')
    if (actualMounts.length !== expectedMounts.size) violations.push('mount count')
    for (const mount of actualMounts) {
      const expected = expectedMounts.get(mount.Destination || '')
      if (!expected || mount.Source !== expected.source || mount.RW !== expected.rw) violations.push(`mount ${mount.Destination || 'unknown'}`)
    }
    if (violations.length) throw new Error(`Sandbox security attestation failed: ${[...new Set(violations)].join(', ')}.`)
  }

  private async cleanup(identity: BackendIdentity): Promise<void> {
    // Destruction is a workspace lease boundary. Never report success after a
    // failed rm; the orchestrator must retain the lease and reap the orphan.
    if (identity.containerId) {
      try { await this.runner.run(['rm', '-f', '--volumes', identity.containerId]) }
      catch (error) {
        // Retry after a manager crash or partial cleanup may find an already
        // removed container. Only a successful daemon query for its full ID
        // proves absence; a second connection failure must keep the lease.
        if (!/^[a-f0-9]{64}$/i.test(identity.containerId)
          || (await this.runner.run(['ps', '-aq', '--no-trunc', '--filter', `id=${identity.containerId}`])).trim()) throw error
      }
    }
    if (identity.networkName) {
      if (this.options.gatewayContainer) {
        await this.runner.run(['network', 'disconnect', '-f', identity.networkName, this.options.gatewayContainer]).catch(() => undefined)
      }
      try {await this.runner.run(['network', 'rm', identity.networkName])}
      catch(error) {
        // Destruction may have succeeded before the SQL acknowledgement was
        // lost. A successful, exact-name daemon query can confirm absence;
        // an unreachable daemon or a remaining network cannot release mounts.
        const remaining=(await this.runner.run(['network','ls','--format','{{.Name}}','--filter',`name=${identity.networkName}`]))
          .split(/\r?\n/).map(name=>name.trim())
        if(remaining.includes(identity.networkName)) throw error
      }
    }
  }
}
