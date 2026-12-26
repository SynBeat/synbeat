import type { NativeRuntimeRunGrant, SignedNativeRuntimeRunGrant, RunApprovalPolicy, RunGrantV1, SandboxPermissionMode, SignedRunGrant } from '@synbeat/types'
import { parseRemoteToolCall, parseRunGrantSkills, parseRunGrantMcps, REMOTE_TOOL_GRANT_MAX_TTL_MS } from '@synbeat/types'
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, timingSafeEqual, verify, type KeyObject } from 'node:crypto'

let testKeys: { privateKey: KeyObject; publicKey: KeyObject } | undefined

function testRunGrantKeys(env: NodeJS.ProcessEnv) {
  if (process.env.NODE_ENV !== 'test' || process.env.VITEST !== 'true') return undefined
  if (env.NODE_ENV !== undefined && env.NODE_ENV !== 'test') return undefined
  return testKeys ??= generateKeyPairSync('ed25519')
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
    .join(',')}}`
}

function privateKey(env: NodeJS.ProcessEnv) {
  const value = String(env.SYNBEAT_RUN_GRANT_PRIVATE_KEY || '').replace(/\\n/g, '\n').trim()
  if (value) return createPrivateKey(value)
  const key = testRunGrantKeys(env)?.privateKey
  if (!key) throw new Error('SYNBEAT_RUN_GRANT_PRIVATE_KEY is required to issue RunGrants.')
  return key
}

function publicKey(env: NodeJS.ProcessEnv) {
  const value = String(env.SYNBEAT_RUN_GRANT_PUBLIC_KEY || '').replace(/\\n/g, '\n').trim()
  if (value) return createPublicKey(value)
  const privateValue = String(env.SYNBEAT_RUN_GRANT_PRIVATE_KEY || '').replace(/\\n/g, '\n').trim()
  if (privateValue) return createPublicKey(createPrivateKey(privateValue))
  const key = testRunGrantKeys(env)?.publicKey
  if (!key) throw new Error('SYNBEAT_RUN_GRANT_PUBLIC_KEY is required to verify RunGrants.')
  return key
}

export function runGrantPublicKeyPem(env: NodeJS.ProcessEnv = process.env): string {
  return publicKey(env).export({ type: 'spki', format: 'pem' }).toString()
}

const NATIVE_GRANT_DOMAIN = 'synbeat.native-runtime.run.v1\n'
const NATIVE_GRANT_FIELDS = ['version', 'kind', 'organizationId', 'ownerUserId', 'nodeId', 'nodeEpoch', 'connectionId', 'bindingRevision', 'credentialGeneration', 'agentId', 'systemSessionId', 'runId', 'workspaceRef', 'permissionMode', 'harness', 'runtimeVersion', 'binaryDigest', 'permissionProfileId', 'permissionProfileDigest', 'nativeModelId', 'instructionsDigest', 'requestDigest', 'issuedAt', 'expiresAt']
export const NATIVE_RUNTIME_MAX_LEASE_MS = 60_000
/** Domain separation prevents native grants from becoming managed Provider credentials. */
export function assertNativeRuntimeRunGrant(value: unknown): asserts value is NativeRuntimeRunGrant {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid native runtime grant.')
  const p = value as Record<string, unknown>
  const id = (key: string) => typeof p[key] === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/.test(p[key] as string)
  const digest = (key: string) => typeof p[key] === 'string' && /^[a-f0-9]{64}$/.test(p[key] as string)
  const time = (key: string) => typeof p[key] === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(p[key] as string) && Number.isFinite(Date.parse(p[key] as string))
  if (Object.keys(p).length !== NATIVE_GRANT_FIELDS.length || Object.keys(p).some(key => !NATIVE_GRANT_FIELDS.includes(key))
    || p.version !== 1 || p.kind !== 'native-runtime' || (p.harness !== 'codex' && p.harness !== 'claude-code')
    || !['organizationId', 'nodeId', 'nodeEpoch', 'connectionId', 'agentId', 'systemSessionId', 'runId', 'workspaceRef'].every(id)
    || !['binaryDigest', 'permissionProfileDigest', 'instructionsDigest', 'requestDigest'].every(digest)
    || !['ownerUserId', 'bindingRevision', 'credentialGeneration'].every(key => Number.isSafeInteger(p[key]) && Number(p[key]) > 0)
    || !['read-only', 'workspace-write'].includes(String(p.permissionMode))
    || typeof p.runtimeVersion !== 'string' || !/^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(p.runtimeVersion) || p.runtimeVersion.length > 120
    || typeof p.permissionProfileId !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(p.permissionProfileId)
    || typeof p.nativeModelId !== 'string' || !p.nativeModelId.trim() || p.nativeModelId.length > 160 || /[\u0000-\u001f]/.test(p.nativeModelId)
    || !time('issuedAt') || !time('expiresAt')) throw new Error('Invalid native runtime grant.')
  const lifetime = Date.parse(p.expiresAt as string) - Date.parse(p.issuedAt as string)
  if (lifetime <= 0 || lifetime > NATIVE_RUNTIME_MAX_LEASE_MS) throw new Error('Invalid native runtime lease.')
}
export function nativeRuntimeRequestDigest(query: string): string {
  return createHash('sha256').update('synbeat.native-runtime.prompt.v1\n' + query).digest('hex')
}
export function nativeRuntimeInstructionsDigest(instructions: string): string {
  return createHash('sha256').update('synbeat.native-runtime.instructions.v1\n' + instructions).digest('hex')
}
/** Everything except the renewable timestamps remains immutable within one run. */
export function nativeRuntimeGrantBoundary(grant: NativeRuntimeRunGrant): string {
  assertNativeRuntimeRunGrant(grant)
  const { issuedAt: _issued, expiresAt: _expires, ...scope } = grant
  return createHash('sha256').update(NATIVE_GRANT_DOMAIN + canonicalJson(scope)).digest('hex')
}
export function signNativeRuntimeRunGrant(payload: NativeRuntimeRunGrant, env: NodeJS.ProcessEnv = process.env): SignedNativeRuntimeRunGrant {
  assertNativeRuntimeRunGrant(payload)
  // An opt-in issuer is required even in development; no shared development signing key.
  if (!env.SYNBEAT_RUN_GRANT_PRIVATE_KEY) throw new Error('An explicit native grant signing key is required.')
  const snapshot = structuredClone(payload)
  const payloadDigest = createHash('sha256').update(NATIVE_GRANT_DOMAIN + canonicalJson(snapshot)).digest('hex')
  return { payload: snapshot, payloadDigest, signature: sign(null, Buffer.from(payloadDigest, 'hex'), privateKey(env)).toString('base64url') }
}
/** Admission tolerance for freshly polled native leases only. */
export const NATIVE_LEASE_CLOCK_SKEW_MS = 60_000
/** A stateless signature/time check cannot measure elapsed time on a slow
 * device. Callers admitting a future issue time must also track nativeLeaseDeadline. */
export function verifyNativeRuntimeRunGrant(value: unknown, pem: string, now = Date.now(), issuedAheadMs = 0): value is SignedNativeRuntimeRunGrant {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value) || !pem || !Number.isFinite(now)) return false
    const ahead = Number.isFinite(issuedAheadMs) && issuedAheadMs > 0 ? issuedAheadMs : 0
    const signed = value as SignedNativeRuntimeRunGrant
    if (Object.keys(value).length !== 3 || Object.keys(value).some(key => !['payload', 'payloadDigest', 'signature'].includes(key))) return false
    assertNativeRuntimeRunGrant(signed.payload)
    const digest = createHash('sha256').update(NATIVE_GRANT_DOMAIN + canonicalJson(signed.payload)).digest('hex')
    return typeof signed.payloadDigest === 'string' && equalHex(digest, signed.payloadDigest)
      && typeof signed.signature === 'string' && /^[A-Za-z0-9_-]{86}$/.test(signed.signature)
      && Date.parse(signed.payload.issuedAt) <= now + ahead && Date.parse(signed.payload.expiresAt) > now
      && verify(null, Buffer.from(digest, 'hex'), createPublicKey(pem), Buffer.from(signed.signature, 'base64url'))
  } catch { return false }
}

/** The Hub issues each start/renewal during its poll. Counting from the local
 * send time conservatively includes the round trip, queueing and process setup.
 * Keep both limits so suspend, wall-clock rollback or a slow clock cannot add
 * time to a live run. Never recompute this deadline on a watchdog check. */
export type NativeLeaseDeadline = { wall: number; monotonic: number }
export function nativeLeaseDeadline(grant: NativeRuntimeRunGrant, now: number, pollStarted: number): NativeLeaseDeadline {
  const received = performance.now(), expires = Date.parse(grant.expiresAt)
  const duration = expires - Date.parse(grant.issuedAt)
  const remaining = Math.min(expires - now, duration - Math.max(0, received - pollStarted))
  if (!Number.isFinite(remaining) || remaining <= 0) throw new Error('Expired native task lease.')
  return { wall: now + remaining, monotonic: received + remaining }
}
export function nativeLeaseRemaining(deadline: NativeLeaseDeadline, now: number): number {
  return Math.min(deadline.wall - now, deadline.monotonic - performance.now())
}

export function encodeRunGrantCapability(grant: SignedRunGrant): string {
  return Buffer.from(JSON.stringify(grant), 'utf8').toString('base64url')
}

export function decodeRunGrantCapability(value: string): SignedRunGrant {
  const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as SignedRunGrant
  if (!parsed?.payload || typeof parsed.payloadDigest !== 'string' || typeof parsed.signature !== 'string') throw new Error('Invalid RunGrant capability.')
  return parsed
}

function equalHex(left: string, right: string): boolean {
  if (!/^[a-f0-9]+$/i.test(left) || !/^[a-f0-9]+$/i.test(right) || left.length !== right.length) return false
  return timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'))
}

export function sandboxPermissionMode(value: unknown): SandboxPermissionMode {
  if (value === 'explore' || value === 'dont_ask') return 'read-only'
  if (!value || value === 'default' || value === 'accept_edits') return 'workspace-write'
  if (value === 'bypass') throw new Error('bypass permission mode cannot be represented by a sandbox grant')
  throw new Error(`Unsupported permission mode: ${String(value)}`)
}

/** This is an approval contract, never a mapping to host bypass or broader mounts. */
export function sandboxApprovalPolicy(mode: unknown): RunApprovalPolicy {
  if (mode !== 'request' && mode !== 'auto' && mode !== 'full') throw new Error(`Unsupported sandbox approval mode: ${String(mode)}`)
  return { version: 1, mode, scope: 'assigned-environment' }
}

function assertApprovalPolicy(payload: RunGrantV1): void {parseRunGrantSkills(payload.skills)
  if(payload.deviceModel!==undefined){
    const d=payload.deviceModel,uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i
    if(!d||Object.keys(d).length!==7||![d.nodeId,d.epoch,d.grantId,d.grantToken].every(v=>typeof v==='string'&&uuid.test(v))
      ||!Number.isSafeInteger(d.grantVersion)||d.grantVersion<1||typeof d.workspaceRef!=='string'||!d.workspaceRef||d.workspaceRef.length>160||d.workspaceRef.includes('\0')
      ||!['cloud_loop','device_loop'].includes(d.mode)||payload.toolExecution||payload.executionTarget||payload.approvalPolicy||payload.teamWorkspace||payload.workInputs
      ||payload.workDelegationId||payload.taskId||payload.relay||payload.skills.length||payload.mcps?.length||payload.network.egress
      ||payload.network.mode!=='model-only'||payload.network.allowedDomains.length||payload.permissionMode!=='read-only'||payload.workspace.access!=='read'
      ||payload.workspace.mountPath!=='/workspace'||payload.secrets.length!==1||payload.harness==='tools-only')throw new Error('Device model grants cannot authorize local tools or cloud execution.')
  }
  const mcps=payload.mcps??[]
  // SQL receipts hash the canonical endpoint. Legacy non-tool runs hash the
  // complete catalog metadata; do not reinterpret those existing signatures.
  if(payload.toolExecution||mcps.some(m=>m.authority)){
    const parsed=parseRunGrantMcps(mcps)
    if(parsed.some(m=>m.sha256!==createHash('sha256').update(canonicalJson({transport:m.transport,url:m.url})).digest('hex')))throw new Error('Invalid MCP configuration digest.')
  }
  if(payload.workInputs!==undefined&&(!payload.workInputs||payload.workInputs.mountPath!=='/inputs'||
    !/^[a-f0-9]{64}$/.test(payload.workInputs.sha256)||Object.keys(payload.workInputs).some(k=>!['sha256','mountPath','workflowNodeId','delegationId'].includes(k))||
    payload.executionTarget||payload.relay||
    (payload.workInputs.delegationId!==undefined&&(typeof payload.workInputs.delegationId!=='string'||!/^[A-Za-z0-9_-]{1,160}$/.test(payload.workInputs.delegationId)||payload.workInputs.workflowNodeId!==undefined||!payload.teamWorkspace))||
    (payload.workInputs.workflowNodeId!==undefined
      ?typeof payload.workInputs.workflowNodeId!=='string'||!/^[A-Za-z0-9_-]{1,160}$/.test(payload.workInputs.workflowNodeId)||!payload.teamWorkspace
      :payload.workInputs.delegationId===undefined&&Boolean(payload.teamWorkspace||payload.toolExecution?.room))))throw new Error('Work input snapshots require an exact private or workflow or delegated-team read-only mount.')
  if (payload.toolExecution !== undefined) {
    const tools = payload.toolExecution
    if (!tools || Object.keys(tools).some(key => !['scope', 'projectMemory', 'room', 'mcpOnly','deviceWorkspace'].includes(key))
      || tools.projectMemory !== undefined && typeof tools.projectMemory !== 'boolean') throw new Error('Invalid tool execution grant.')
    const scope = parseRemoteToolCall({ version: 1, id: 'validate', scope: tools.scope, deadlineAt: 1, operation: { operation: 'read', path: 'validate' } }).scope
    const room = tools.room
    if (room !== undefined && (!room || Object.keys(room).length !== 2 ||
      ![room.roomId, room.jobId].every(id => typeof id === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/.test(id)))) throw new Error('Invalid room tool execution scope.')
    if(tools.mcpOnly!==undefined&&(tools.mcpOnly!==true||room||tools.projectMemory||!mcps.length
      ||!/^([a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/i.test(scope.nodeId)
      ||!/^([a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/i.test(scope.nodeEpoch)))throw new Error('Invalid device MCP boundary.')
    if(tools.deviceWorkspace!==undefined){
      const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i
      const [prefix,id,mode]=scope.consentId.split(':')
      if(tools.deviceWorkspace!==true||tools.mcpOnly||room||mcps.length||payload.skills.length||payload.workInputs
        ||payload.network.mode!=='offline'||scope.consentId!==`workspace-grant:${id}:cloud`
        ||!uuid.test(id)||![scope.nodeId,scope.nodeEpoch].every(value=>uuid.test(value)))throw new Error('Invalid device workspace grant.')
    }
    const maximumDuration = room || tools.mcpOnly ? 30 * 60_000 : REMOTE_TOOL_GRANT_MAX_TTL_MS
    if (scope.organizationId !== payload.organizationId || scope.agentId !== payload.agentId
      || scope.sessionId !== payload.systemSessionId || scope.runId !== payload.runId || !tools.deviceWorkspace&&scope.workspaceRef !== payload.workspaceId
      || !tools.mcpOnly && !tools.deviceWorkspace && scope.nodeId !== 'cloud-sandbox' || payload.harness !== 'tools-only'
      || payload.executionTarget || payload.workDelegationId || payload.taskId || payload.relay
      || (room ? scope.consentId !== room.jobId || !payload.teamWorkspace || payload.teamWorkspace.mountPath !== '/team' || !['read','write'].includes(payload.teamWorkspace.access) || tools.projectMemory
        : Boolean(payload.teamWorkspace))
      || (payload.network.egress
        ? payload.network.mode !== 'restricted' || payload.network.allowedDomains.length !== 1 || payload.workspace.access !== 'write'
        : payload.network.mode !== 'offline' || payload.network.allowedDomains.length !== 0 || payload.approvalPolicy !== undefined)
      || payload.secrets.length || (mcps.length>0&&(!payload.network.egress||mcps.some(m=>!m.authority)))
      || payload.workspace.mountPath !== '/workspace'
      || payload.workspace.access === 'read' && payload.teamWorkspace?.access === 'write'
      || !(payload.permissionMode === 'read-only' && payload.workspace.access === 'read'
        || payload.permissionMode === 'workspace-write' && payload.workspace.access === 'write')
      || !Number.isFinite(Date.parse(payload.issuedAt)) || !Number.isFinite(Date.parse(payload.expiresAt))
      || Date.parse(payload.expiresAt) <= Date.parse(payload.issuedAt)
      || Date.parse(payload.expiresAt) - Date.parse(payload.issuedAt) > maximumDuration
      || !Number.isInteger(payload.limits.timeoutSeconds) || payload.limits.timeoutSeconds < 1 || payload.limits.timeoutSeconds > maximumDuration / 1000
      || ![payload.limits.cpu, payload.limits.memoryMb, payload.limits.diskMb, payload.limits.pids].every(value => Number.isFinite(value) && value > 0)) {
      throw new Error('Tools-only grants require one exact workspace and no model or delegated authority.')
    }
  } else if (payload.harness === 'tools-only') throw new Error('Tools-only execution requires a signed tool scope.')
  const egress = payload.network.egress
  if (egress !== undefined) {
    let origin: URL
    try { origin = new URL(egress.proxyOrigin) } catch { throw new Error('Invalid egress proxy origin.') }
    if (!payload.approvalPolicy || payload.executionTarget || payload.network.mode === 'offline'
      || origin.protocol !== 'https:' || origin.origin !== egress.proxyOrigin
      || !payload.network.allowedDomains.includes(origin.hostname)
      || Object.keys(egress).some(key => key !== 'proxyOrigin')) throw new Error('Egress requires a signed cloud policy and an exact HTTPS proxy origin.')
  }
  const policy = payload.approvalPolicy
  if (policy === undefined) return
  if (!policy || policy.version !== 1 || policy.scope !== 'assigned-environment'
    || !['request', 'auto', 'full'].includes(policy.mode)
    || Object.keys(policy).some(key => !['version', 'mode', 'scope'].includes(key))) {
    throw new Error('Invalid sandbox approval policy.')
  }
  // Desktop extra authority belongs to the device owner, never to a Hub grant.
  if (payload.executionTarget) throw new Error('Cloud approval policy cannot authorize a desktop execution target.')
  if (!['read-only', 'workspace-write'].includes(payload.permissionMode)
    || !['read', 'write'].includes(payload.workspace.access) || payload.workspace.mountPath !== '/workspace'
    || !['offline', 'model-only', 'restricted'].includes(payload.network.mode)) {
    throw new Error('Sandbox approval policy requires an explicit resource boundary.')
  }
  if (payload.permissionMode === 'read-only' && (payload.workspace.access !== 'read' || payload.teamWorkspace?.access === 'write')) {
    throw new Error('Read-only sandbox approval policy cannot authorize writable workspace mounts.')
  }
}

export function signRunGrant(payload: RunGrantV1, env: NodeJS.ProcessEnv = process.env): SignedRunGrant {
  assertApprovalPolicy(payload)
  const payloadDigest = createHash('sha256').update(canonicalJson(payload)).digest('hex')
  const signature = sign(null, Buffer.from(payloadDigest, 'hex'), privateKey(env)).toString('base64url')
  return { payload, payloadDigest, signature }
}

export function verifySignedRunGrant(grant: SignedRunGrant, env: NodeJS.ProcessEnv = process.env, now = new Date()): boolean {
  if (grant.payload.version !== 1) return false
  try { assertApprovalPolicy(grant.payload) } catch { return false }
  const digest = createHash('sha256').update(canonicalJson(grant.payload)).digest('hex')
  if (!equalHex(digest, grant.payloadDigest)) return false
  let signatureValid = false
  try { signatureValid = verify(null, Buffer.from(digest, 'hex'), publicKey(env), Buffer.from(grant.signature, 'base64url')) } catch { return false }
  const issuedAt = Date.parse(grant.payload.issuedAt)
  const expiresAt = Date.parse(grant.payload.expiresAt)
  return signatureValid && Number.isFinite(issuedAt) && Number.isFinite(expiresAt) && issuedAt <= now.getTime() && expiresAt > now.getTime()
}

export { runGrantRenewalBoundary, isValidRunGrantRenewal } from '@synbeat/types'

/** Immutable tools-only isolation boundary. Run identity and approval preference rotate independently. */
export function toolEnvironmentBoundary(payload: RunGrantV1): string {
  if (!payload.toolExecution) throw new Error('A tools-only boundary is required.')
  const { runId: _run, attempt: _attempt, issuedAt: _issued, expiresAt: _expires,
    policyDecisionId: _decision, approvalPolicy: _approval, limits, toolExecution, ...boundary } = payload
  const { runId: _scopeRun, nodeEpoch: _epoch, ...scope } = toolExecution.scope
  const { timeoutSeconds: _timeout, ...resources } = limits
  return canonicalJson({ ...boundary, limits: resources, toolExecution: { ...toolExecution, scope } })
}
