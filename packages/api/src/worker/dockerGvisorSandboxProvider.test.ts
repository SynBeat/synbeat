import { sandboxApprovalPolicy, signRunGrant } from '../security/runGrant.js'
import type { RunGrantV1 } from '@synbeat/types'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PassThrough } from 'node:stream'
import { EventEmitter } from 'node:events'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { runGrantPublicKeyPem } from '@synbeat/security'
import {
  DockerGvisorSandboxProvider,
  type DockerCommandRunner,
  type WorkspaceQuotaRunner,
} from './dockerGvisorSandboxProvider.js'
import { SandboxPreflightFailed, SANDBOX_TOOL_WORKER, type SandboxLaunchSpec } from './sandboxProvider.js'

// The CLI and inspect data are fixtures, including the POSIX identity. This
// permits Windows protocol tests without claiming native gVisor qualification.
const originalGetgid = process.getgid
beforeEach(() => { if (!originalGetgid) Object.defineProperty(process, 'getgid', { value: () => 1000, configurable: true }) })
afterEach(() => { if (!originalGetgid) Reflect.deleteProperty(process, 'getgid'); vi.restoreAllMocks() })

function launchSpec(networkMode: 'offline' | 'model-only' = 'model-only', withTeamWorkspace = false): SandboxLaunchSpec {
  const now = new Date()
  const payload: RunGrantV1 = {
    version: 1, organizationId: 'o', workspaceId: 'w', agentId: 'a', systemSessionId: 's', runId: 'r', attempt: 1,
    harness: 'pi', permissionMode: 'workspace-write', workspace: { access: 'write', mountPath: '/workspace' },
    ...(withTeamWorkspace ? { teamWorkspace: { access: 'read' as const, mountPath: '/team' as const } } : {}),
    skills: [],
    network: { mode: networkMode, allowedDomains: networkMode === 'model-only' ? ['model.internal'] : [] }, secrets: [],
    limits: { cpu: 2, memoryMb: 1024, diskMb: 4096, pids: 128, timeoutSeconds: 60 }, policyDecisionId: 'p',
    issuedAt: now.toISOString(), expiresAt: new Date(now.getTime() + 60_000).toISOString(),
  }
  return {
    grant: signRunGrant(payload, {}),
    image: `runtime@sha256:${'a'.repeat(64)}`,
    workspaceSource: '/srv/w',
    ...(withTeamWorkspace ? { teamWorkspaceSource: '/srv/team' } : {}),
    skillSources: [],
  }
}

function inspectJson(runtime = 'runsc', network = 'synbeat-run-i1', withTeamWorkspace = false, withGatewayCa = false, entrypoint = ['node', '/app/packages/runtime-executor/dist/bin.js'], writableTeam = false): string {
  return JSON.stringify([{
    Config: {
      Image: `runtime@sha256:${'a'.repeat(64)}`,
      User: '65532:65532',
      Entrypoint: entrypoint,
      Labels: { 'synbeat.instance_id': 'i1', 'synbeat.run_id': 'r' },
      Env: withGatewayCa ? ['NODE_EXTRA_CA_CERTS=/opt/synbeat/certs/gateway-ca.pem'] : [],
    },
    HostConfig: {
      Runtime: runtime,
      ReadonlyRootfs: true,
      Privileged: false,
      CapAdd: null,
      CapDrop: ['ALL'],
      GroupAdd: [String(process.getgid?.() ?? 0)],
      SecurityOpt: ['no-new-privileges:true'],
      PidsLimit: 128,
      Memory: 1024 * 1024 * 1024,
      NanoCpus: 2_000_000_000,
      NetworkMode: network,
      ExtraHosts: withGatewayCa ? ['model.internal:172.19.0.2'] : null,
      IpcMode: 'private',
      Devices: [],
      DeviceRequests: [],
      PortBindings: {},
      Tmpfs: { '/tmp': 'rw,noexec,nosuid,nodev,size=268435456' },
    },
    Mounts: [
      { Source: '/srv/w', Destination: '/workspace', RW: true },
      ...(withTeamWorkspace ? [{ Source: '/srv/team', Destination: '/team', RW: writableTeam }] : []),
      ...(withGatewayCa ? [{ Source: '/etc/synbeat/gateway-ca.crt', Destination: '/opt/synbeat/certs/gateway-ca.pem', RW: false }] : []),
    ],
  }])
}

class Runner implements DockerCommandRunner {
  calls: string[][] = []
  constructor(private readonly inspectedRuntime = 'runsc', private readonly internal = true, private readonly entrypoint = ['node', '/app/packages/runtime-executor/dist/bin.js']) {}
  async run(args: string[]) {
    this.calls.push(args)
    if (args[0] === 'info') return JSON.stringify({ runc: {}, runsc: {} })
    if (args[0] === 'network' && args[1] === 'inspect') {
      if (args.includes('{{json .Containers}}')) return JSON.stringify({ gateway: { Name: 'model-gateway-1', IPv4Address: '172.19.0.2/16' } })
      return String(this.internal)
    }
    if (args[0] === 'network' && args[1] === 'create') return 'network-id'
    if (args[0] === 'create') return 'container-1'
    if (args[0] === 'inspect') {
      const create = this.calls.find((call) => call[0] === 'create') || []
      const inspected = JSON.parse(inspectJson(
        this.inspectedRuntime,
        args[1] === 'container-1' && this.calls.some((call) => call[1] === 'create' && call[0] === 'network') ? 'synbeat-run-i1' : 'synbeat-model-only',
        create.some((value) => value.includes('dst=/team')),
        create.some((value) => value.includes('dst=/opt/synbeat/certs/gateway-ca.pem')),
        this.entrypoint,
        create.some((value) => value.includes('dst=/team,readonly=false')),
      ))
      if (create.includes(SANDBOX_TOOL_WORKER)) {
        inspected[0].Config.Entrypoint = ['node']; inspected[0].Config.Cmd = [SANDBOX_TOOL_WORKER]; inspected[0].Config.WorkingDir = '/workspace'
        inspected[0].Config.Env = create.flatMap((value, i) => value === '--env' ? [create[i + 1]] : [])
        inspected[0].HostConfig.NetworkMode = create[create.indexOf('--network') + 1]
        inspected[0].Mounts[0].RW = !create.some(value => value.includes('dst=/workspace,readonly=true'))
      }
      for (const value of create) {
        const mount = value.match(/^type=bind,src=(.+),dst=(\/opt\/synbeat\/skills\/[a-f0-9]{64}|\/inputs),readonly=(true|false)$/)
        if (mount) inspected[0].Mounts.push({ Source: mount[1], Destination: mount[2], RW: mount[3] !== 'true' })
      }
      return JSON.stringify(inspected)
    }
    if (args[0] === 'wait') return '0'
    return ''
  }
}

describe('DockerGvisorSandboxProvider', () => {
  it.each(['absent','present','daemon-unavailable'] as const)('confirms network cleanup using an exact successful daemon query: %s',async state=> {
    let reads=0
    const runner:DockerCommandRunner={run:async args=> {
      if(args[0]==='ps') return ''
      if(args[0]==='network'&&args[1]==='rm') throw new Error('network removal failed')
      if(args[0]==='network'&&args[1]==='ls') {
        if(++reads===1) return 'synbeat-run-i1'
        if(state==='daemon-unavailable') throw new Error('daemon unavailable')
        return state==='present'?'synbeat-run-i1':'synbeat-run-i10'
      }
      return ''
    }}
    const provider=new DockerGvisorSandboxProvider({runner,runGrantPublicKey:runGrantPublicKeyPem({})})
    const backend=(await provider.lookup('i1'))!
    if(state==='absent') await expect(provider.destroy(backend)).resolves.toBeUndefined()
    else await expect(provider.destroy(backend)).rejects.toThrow(state==='present'?'network removal failed':'daemon unavailable')
  })
  it.each([
    {container:'',network:'',complete:false},
    {container:'',network:'partial-network',complete:false},
    {container:'container-id',network:'run-network',complete:true},
  ])('distinguishes complete creation from partial recovery resources: $container / $network',async value=> {
    const runner:DockerCommandRunner={run:async args=> {
      if(args[0]==='ps') {expect(args).toContain('--no-trunc');return value.container}
      return value.network
    }}
    const provider=new DockerGvisorSandboxProvider({runner,runGrantPublicKey:runGrantPublicKeyPem({})})
    const observed=await provider.recoveryLookup('instance')
    expect(observed.creationComplete).toBe(value.complete)
    expect(observed.backendRef===null).toBe(!value.container&&!value.network)
  })
  it('saves the container receipt before attestation can fail and remove the container',async()=>{
    const runner=new Runner('runc')
    const provider=new DockerGvisorSandboxProvider({runner,runGrantPublicKey:'unused',modelNetwork:'synbeat-model-only'})
    let saved:string|undefined
    await expect(provider.launch('i1',launchSpec(),async(ref,complete)=>{
      expect(complete).toBe(true)
      expect(runner.calls.some(call=>call[0]==='inspect')).toBe(false)
      saved=ref
    })).rejects.toThrow()
    expect(saved).toBeTruthy()
    expect(runner.calls).toContainEqual(['rm','-f','--volumes','container-1'])
    expect(await provider.recoveryLookup('i1',saved)).toEqual({backendRef:saved,creationComplete:true})
  })

  it('removes a container that appears while removing its dedicated run network',async()=>{
    let removedNetwork=false,removedContainer=false
    const provider=new DockerGvisorSandboxProvider({runGrantPublicKey:'unused',runner:{run:async args=>{
      if(args[0]==='ps') return removedNetwork&&!removedContainer?'late-container':''
      if(args[1]==='ls') return removedNetwork?'':'synbeat-run-i1'
      if(args[1]==='rm') removedNetwork=true
      if(args[0]==='rm'&&args.at(-1)==='late-container') removedContainer=true
      return ''
    }}})
    const observed=await provider.recoveryLookup('i1')
    expect(observed.creationComplete).toBe(true)
    await provider.destroy(observed.backendRef!)
    expect(removedContainer).toBe(true)
  })
  function toolsSpec(readOnly = false): SandboxLaunchSpec {
    const spec = launchSpec('offline')
    spec.grant = signRunGrant({ ...spec.grant.payload, harness: 'tools-only',
      ...(readOnly ? { permissionMode: 'read-only', workspace: { access: 'read', mountPath: '/workspace' } } : {}),
      toolExecution: { scope: { organizationId: 'o', userId: 'owner', agentId: 'a', sessionId: 's', runId: 'r',
        nodeId: 'cloud-sandbox', nodeEpoch: 'epoch', consentId: 'consent', workspaceRef: 'w' } } }, {})
    return spec
  }
  function toolProvider(runner: Runner) {
    return new DockerGvisorSandboxProvider({ runner, runGrantPublicKey: runGrantPublicKeyPem({}),
      workspaceQuotaCommand: '/quota', quotaRunner: { ensure: async () => undefined } })
  }
  it.each([false,true])('attests immutable input mounts before starting; writable backend: %s',async writable=>{
    const runner=new Runner(),spec=toolsSpec(),sha256='c'.repeat(64),original=runner.run.bind(runner)
    spec.grant=signRunGrant({...spec.grant.payload,workInputs:{sha256,mountPath:'/inputs'}},{})
    spec.workInputSource={sha256,source:'/srv/inputs/snapshot'}
    runner.run=async args=>{
      const result=await original(args)
      if(writable&&args[0]==='inspect'){
        const inspected=JSON.parse(result);inspected[0].Mounts.find((m:{Destination:string})=>m.Destination==='/inputs').RW=true
        return JSON.stringify(inspected)
      }
      return result
    }
    const provider=toolProvider(runner)
    if(writable){await expect(provider.launch('i1',spec)).rejects.toThrow('mount');expect(runner.calls).not.toContainEqual(['start','container-1'])}
    else await provider.destroy((await provider.launch('i1',spec)).backendRef)
    expect(runner.calls.find(c=>c[0]==='create')).toContain('type=bind,src=/srv/inputs/snapshot,dst=/inputs,readonly=true')
  })
  it.each([false, true])('attests one read-only mount for a shared skill artifact; writable backend: %s', async writable => {
    const runner = new Runner(), spec = toolsSpec(), sha256 = 'b'.repeat(64)
    const skills = ['first', 'second'].map(id => ({ id, version: '1', sha256 }))
    spec.grant = signRunGrant({ ...spec.grant.payload, skills }, {})
    spec.skillSources = skills.map(skill => ({ ...skill, source: '/srv/skills/' + sha256 }))
    const original = runner.run.bind(runner)
    runner.run = async args => {
      const result = await original(args)
      if (writable && args[0] === 'inspect') {
        const inspected = JSON.parse(result)
        inspected[0].Mounts.find((mount: { Destination: string }) => mount.Destination.endsWith(sha256)).RW = true
        return JSON.stringify(inspected)
      }
      return result
    }
    const provider = toolProvider(runner)
    if (writable) {
      await expect(provider.launch('i1', spec)).rejects.toThrow('mount')
      expect(runner.calls).not.toContainEqual(['start', 'container-1'])
    } else {
      const handle = await provider.launch('i1', spec)
      await provider.destroy(handle.backendRef)
    }
    const mounts = runner.calls.find(call => call[0] === 'create')!.filter(value => value.includes('dst=/opt/synbeat/skills/'))
    expect(mounts).toEqual([`type=bind,src=/srv/skills/${sha256},dst=/opt/synbeat/skills/${sha256},readonly=true`])
  })

  it.each(['quota','attestation'])('does not start tools when the grant expires during %s',async stage=>{
    const runner=new Runner(),spec=toolsSpec(),original=runner.run.bind(runner)
    const expire=()=>vi.spyOn(Date,'now').mockReturnValue(Date.parse(spec.grant.payload.expiresAt)+1)
    runner.run=async args=>{const result=await original(args);if(stage==='attestation'&&args[0]==='inspect')expire();return result}
    const provider=new DockerGvisorSandboxProvider({runner,runGrantPublicKey:runGrantPublicKeyPem({}),workspaceQuotaCommand:'/quota',quotaRunner:{ensure:async()=>{if(stage==='quota')expire()}}})
    await expect(provider.launch('i1',spec)).rejects.toThrow('expired')
    expect(runner.calls).not.toContainEqual(['start','container-1'])
    if(stage==='quota')expect(runner.calls.some(c=>c[0]==='create')).toBe(false)
    else expect(runner.calls).toContainEqual(['rm','-f','--volumes','container-1'])
  })
  it.each([false, true])('launches a signed offline tools-only worker with read-only=%s and no Loop attach', async readOnly => {
    const runner = new Runner(), provider = toolProvider(runner), handle = await provider.launch('i1', toolsSpec(readOnly))
    const create = runner.calls.find(call => call[0] === 'create')!
    expect(create).toEqual(expect.arrayContaining(['--entrypoint', 'node', '--workdir', '/workspace', '--network', 'none', 'NODE_OPTIONS=']))
    expect(create.at(-1)).toBe(SANDBOX_TOOL_WORKER)
    expect(runner.calls.some(call => call[0] === 'network')).toBe(false)
    await expect(handle.connect()).rejects.toThrow('cannot attach an Agent Loop')
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true })
    Object.assign(runner, { attach: () => child as unknown as ChildProcessWithoutNullStreams })
    const channel = await handle.connectTools!()
    await expect(handle.connectTools!()).rejects.toThrow('cannot be reattached')
    await channel.close(); await provider.destroy(handle.backendRef)
  })
  it.each([false, true])('attests both room mounts for a tools-only worker with read-only=%s', async readOnly => {
    const spec = toolsSpec(readOnly), runner = new Runner()
    const payload = spec.grant.payload
    const teamWorkspace = { mountPath:'/team' as const, access:payload.workspace.access }
    expect(() => signRunGrant({ ...payload, teamWorkspace }, {})).toThrow('Tools-only grants')
    const room = {roomId:'room',jobId:payload.toolExecution!.scope.consentId}
    const toolExecution = {...payload.toolExecution!,room}
    expect(() => signRunGrant({ ...payload, teamWorkspace, toolExecution:{...toolExecution,room:{...room,jobId:'other-job'}} }, {})).toThrow('Tools-only grants')
    spec.grant = signRunGrant({ ...payload, teamWorkspace, toolExecution }, {})
    spec.teamWorkspaceSource = '/srv/team'
    const provider = toolProvider(runner)
    const handle = await provider.launch('i1',spec)
    expect(runner.calls.find(call => call[0] === 'create')).toEqual(expect.arrayContaining([
      `type=bind,src=/srv/w,dst=/workspace,readonly=${readOnly}`,
      `type=bind,src=/srv/team,dst=/team,readonly=${readOnly}`,
      '--network','none',SANDBOX_TOOL_WORKER,
    ]))
    await provider.destroy(handle.backendRef)
  })
  it('attests the isolated gateway network for a network-enabled tools worker', async () => {
    const runner = new Runner(), spec = toolsSpec()
    spec.grant = signRunGrant({ ...spec.grant.payload, approvalPolicy: sandboxApprovalPolicy('request'),
      network: { mode: 'restricted', allowedDomains: ['model.internal'], egress: { proxyOrigin: 'https://model.internal:8443' } } }, {})
    await expect(toolProvider(runner).launch('i1', spec)).rejects.toThrow('per-Run gateway')
    expect(runner.calls).toHaveLength(0)
    const provider = new DockerGvisorSandboxProvider({ runner, runGrantPublicKey: runGrantPublicKeyPem({}),
      workspaceQuotaCommand: '/quota', quotaRunner: { ensure: async () => undefined },
      gatewayContainer: 'model-gateway-1', gatewayAlias: 'model.internal', gatewayCaCert: '/etc/synbeat/gateway-ca.crt' })
    const handle = await provider.launch('i1', spec)
    expect(runner.calls.find(call => call.slice(0, 2).join(' ') === 'network create')).toContain('--internal')
    expect(runner.calls.find(call => call[0] === 'create')).toEqual(expect.arrayContaining(['--network', 'synbeat-run-i1', 'model.internal:172.19.0.2', 'NODE_EXTRA_CA_CERTS=/opt/synbeat/certs/gateway-ca.pem']))
    await provider.destroy(handle.backendRef)
    expect(runner.calls).toContainEqual(['network', 'rm', 'synbeat-run-i1'])
  })
  it.each(['command', 'environment', 'network', 'mount'])('never starts a tool container with changed %s attestation', async field => {
    const runner = new Runner(), original = runner.run.bind(runner)
    runner.run = async args => {
      const raw = await original(args)
      if (args[0] !== 'inspect') return raw
      const data = JSON.parse(raw)
      if (field === 'command') data[0].Config.Cmd = ['/app/packages/runtime-executor/dist/bin.js']
      if (field === 'environment') data[0].Config.Env.push('MODEL_API_KEY=fixture-only')
      if (field === 'network') data[0].HostConfig.NetworkMode = 'bridge'
      if (field === 'mount') data[0].Mounts.push({ Source: '/srv', Destination: '/host', RW: true })
      return JSON.stringify(data)
    }
    await expect(toolProvider(runner).launch('i1', toolsSpec())).rejects.toThrow('security attestation failed')
    expect(runner.calls).not.toContainEqual(['start', 'container-1'])
    expect(runner.calls).toContainEqual(['rm', '-f', '--volumes', 'container-1'])
  })
  it('refuses unsigned tool scopes and missing disk quotas before side effects', async () => {
    const runner = new Runner(), spec = toolsSpec()
    spec.grant.signature = 'tampered'
    await expect(toolProvider(runner).launch('i1', spec)).rejects.toThrow('invalid')
    expect(runner.calls).toEqual([])
    await expect(new DockerGvisorSandboxProvider({ runner, runGrantPublicKey: runGrantPublicKeyPem({}) }).launch('i1', toolsSpec())).rejects.toThrow('hard workspace disk quota')
    expect(runner.calls).toEqual([])
  })
  it('propagates failed container removal rather than claiming lease-safe destruction', async () => {
    const runner = new Runner(), provider = toolProvider(runner), handle = await provider.launch('i1', toolsSpec())
    const original = runner.run.bind(runner)
    runner.run = async args => { if (args[0] === 'rm') throw new Error('daemon unavailable'); return original(args) }
    await expect(provider.destroy(handle.backendRef)).rejects.toThrow('daemon unavailable')
  })
  it.each([false, true])('confirms an already-removed full container ID without hiding daemon failure=%s', async daemonFailure => {
    const runner = new Runner(), provider = toolProvider(runner), original = runner.run.bind(runner)
    let queries = 0
    runner.run = async args => {
      if (args[0] === 'rm') throw new Error('removal unconfirmed')
      if (args[0] === 'ps') { queries++; if (daemonFailure) throw new Error('daemon unavailable'); return '' }
      return original(args)
    }
    if (daemonFailure) await expect(provider.destroy('f'.repeat(64))).rejects.toThrow('daemon unavailable')
    else await expect(provider.destroy('f'.repeat(64))).resolves.toBeUndefined()
    expect(queries).toBe(1)
  })
  it.each(['read','write'] as const)('prepares room uploads for sandbox access on a %s mount', async (access) => {
    const runner = new Runner()
    const quotaCalls: unknown[][] = []
    const provider = new DockerGvisorSandboxProvider({
      runner,
      quotaRunner: { ensure: async (...args) => { quotaCalls.push(args) } },
      runGrantPublicKey: 'public-key',
      modelNetwork: 'synbeat-model-only',
      workspaceQuotaCommand: '/usr/local/libexec/synbeat-workspace-quota',
    })
    const spec = launchSpec('model-only', true)
    spec.grant = signRunGrant({ ...spec.grant.payload, teamWorkspace: { access, mountPath: '/team' } }, {})
    await provider.launch('i1', spec)
    expect(quotaCalls).toEqual([
      ['/usr/local/libexec/synbeat-workspace-quota', '/srv/w', 4096, 'r'],
      ['/usr/local/libexec/synbeat-workspace-quota', '/srv/team', 4096, 'r'],
    ])
    expect(runner.calls.find((call) => call[0] === 'create')?.join(' ')).toContain(`src=/srv/team,dst=/team,readonly=${access==='read'}`)
  })

  it.each([undefined, 'request', 'auto', 'full'])('retains runsc isolation, per-Run network, quota and attestation under approval mode %s', async (mode) => {
    const runner = new Runner()
    const quotaCalls: unknown[][] = []
    const quotaRunner: WorkspaceQuotaRunner = {
      ensure: async (...args) => { quotaCalls.push(args) },
    }
    const provider = new DockerGvisorSandboxProvider({
      runner,
      quotaRunner,
      runGrantPublicKey: 'public-key',
      gatewayContainer: 'model-gateway-1',
      gatewayAlias: 'model.internal',
      gatewayCaCert: '/etc/synbeat/gateway-ca.crt',
      workspaceQuotaCommand: '/usr/local/libexec/synbeat-workspace-quota',
    })
    const spec = launchSpec('model-only', true)
    if (mode) spec.grant = signRunGrant({ ...spec.grant.payload, approvalPolicy: sandboxApprovalPolicy(mode) }, {})
    const handle = await provider.launch('i1', spec)

    expect(provider.describe()).toEqual({
      kind: 'docker-gvisor', isolation: 'userspace-kernel', perRunNetwork: true,
      postLaunchAttestation: true, workspaceQuota: 'external',
    })
    expect(runner.calls[0]).toEqual(['info', '--format', '{{json .Runtimes}}'])
    expect(quotaCalls).toEqual([['/usr/local/libexec/synbeat-workspace-quota', '/srv/w', 4096, 'r'],['/usr/local/libexec/synbeat-workspace-quota', '/srv/team', 4096, 'r']])
    expect(runner.calls).toContainEqual([
      'network', 'create', '--internal', '--label', 'synbeat.instance_id=i1', '--label', 'synbeat.kind=sandbox-run', 'synbeat-run-i1',
    ])
    expect(runner.calls).toContainEqual(['network', 'connect', '--alias', 'model.internal', 'synbeat-run-i1', 'model-gateway-1'])
    const command = runner.calls.find((call) => call[0] === 'create')!
    expect(command).toEqual(expect.arrayContaining([
      '--runtime', 'runsc', '--read-only', '--user', '65532:65532', '--group-add', String(process.getgid?.() ?? 0), '--cap-drop', 'ALL',
      '--ipc', 'private', '--network', 'synbeat-run-i1',
      '--add-host', 'model.internal:172.19.0.2',
    ]))
    expect(command.join(' ')).toContain('dst=/workspace,readonly=false')
    expect(command.join(' ')).toContain('src=/srv/team,dst=/team,readonly=true')
    expect(command.join(' ')).toContain('src=/etc/synbeat/gateway-ca.crt,dst=/opt/synbeat/certs/gateway-ca.pem,readonly=true')
    expect(runner.calls).toContainEqual(['inspect', 'container-1'])
    expect(runner.calls).toContainEqual(['start', 'container-1'])

    await provider.destroy(handle.backendRef)
    expect(runner.calls).toContainEqual(['rm', '-f', '--volumes', 'container-1'])
    expect(runner.calls).toContainEqual(['network', 'disconnect', '-f', 'synbeat-run-i1', 'model-gateway-1'])
    expect(runner.calls).toContainEqual(['network', 'rm', 'synbeat-run-i1'])
  })

  it('refuses runc before calling Docker', async () => {
    const runner = new Runner()
    const provider = new DockerGvisorSandboxProvider({ runner, runtime: 'runc', runGrantPublicKey: 'public-key', modelNetwork: 'synbeat-model-only' })
    await expect(provider.launch('i1', launchSpec())).rejects.toThrow('Only a registered gVisor')
    expect(runner.calls).toEqual([])
  })

  it('refuses a model network without a trusted gateway CA', async () => {
    const runner = new Runner()
    const provider = new DockerGvisorSandboxProvider({
      runner, runGrantPublicKey: 'public-key', gatewayContainer: 'model-gateway-1',
    })
    await expect(provider.launch('i1', launchSpec('model-only'))).rejects.toThrow('CA certificate')
    expect(runner.calls).toEqual([])
  })

  it('fails closed when runsc is not registered', async () => {
    const runner: DockerCommandRunner = { run: async () => JSON.stringify({ runc: {} }) }
    const provider = new DockerGvisorSandboxProvider({ runner, runGrantPublicKey: 'public-key', modelNetwork: 'synbeat-model-only' })
    await expect(provider.launch('i1', launchSpec())).rejects.toThrow('not registered')
  })

  it('removes an unattested container and never starts it', async () => {
    const runner = new Runner('runc')
    const provider = new DockerGvisorSandboxProvider({ runner, runGrantPublicKey: 'public-key', modelNetwork: 'synbeat-model-only' })
    await expect(provider.launch('i1', launchSpec())).rejects.toThrow('security attestation failed: gVisor runtime')
    expect(runner.calls).toContainEqual(['rm', '-f', '--volumes', 'container-1'])
    expect(runner.calls).not.toContainEqual(['start', 'container-1'])
  })

  it('rejects a container that omits the Hub file group', async () => {
    const runner = new Runner()
    const originalRun = runner.run.bind(runner)
    runner.run = async (args) => {
      const result = await originalRun(args)
      if (args[0] !== 'inspect') return result
      const inspected = JSON.parse(result)
      inspected[0].HostConfig.GroupAdd = []
      return JSON.stringify(inspected)
    }
    const provider = new DockerGvisorSandboxProvider({ runner, runGrantPublicKey: 'public-key', modelNetwork: 'synbeat-model-only' })
    await expect(provider.launch('i1', launchSpec())).rejects.toThrow('security attestation failed: Workspace file group')
    expect(runner.calls).not.toContainEqual(['start', 'container-1'])
  })

  it('rejects a runtime image with the wrong executor entrypoint', async () => {
    const runner = new Runner('runsc', true, ['/bin/sh'])
    const provider = new DockerGvisorSandboxProvider({ runner, runGrantPublicKey: 'public-key', modelNetwork: 'synbeat-model-only' })
    await expect(provider.launch('i1', launchSpec())).rejects.toThrow('security attestation failed: runtime executor entrypoint')
    expect(runner.calls).not.toContainEqual(['start', 'container-1'])
  })

  it('fails closed when the development shared network has external egress', async () => {
    const runner = new Runner('runsc', false)
    const provider = new DockerGvisorSandboxProvider({ runner, runGrantPublicKey: 'public-key', modelNetwork: 'ordinary-bridge' })
    await expect(provider.launch('i1', launchSpec())).rejects.toThrow('must be configured as internal')
  })

  it('does not claim preflight failure when a Docker create response is lost', async()=>{
    const runner=new Runner()
    const original=runner.run.bind(runner)
    runner.run=async args=>{if(args[0]==='create')throw new Error('create response lost');return original(args)}
    const provider=new DockerGvisorSandboxProvider({runner,runGrantPublicKey:'public-key',modelNetwork:'synbeat-model-only'})
    const failure=await provider.launch('i1',launchSpec()).catch(error=>error)
    expect(failure).toBeInstanceOf(Error)
    expect(failure).not.toBeInstanceOf(SandboxPreflightFailed)
  })

  it('blocks launch when the external quota boundary fails', async () => {
    const runner = new Runner()
    const quotaRunner: WorkspaceQuotaRunner = { ensure: async () => { throw new Error('quota unavailable') } }
    const provider = new DockerGvisorSandboxProvider({
      runner, quotaRunner, runGrantPublicKey: 'public-key', modelNetwork: 'synbeat-model-only', workspaceQuotaCommand: '/quota',
    })
    await expect(provider.launch('i1', launchSpec())).rejects.toMatchObject({name:'SandboxPreflightFailed',message:'quota unavailable'})
    expect(runner.calls).toEqual([['info', '--format', '{{json .Runtimes}}']])
  })
})
