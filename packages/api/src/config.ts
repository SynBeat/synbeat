import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const HUB_PROTOCOL_VERSION = '1'

export interface HubServerConfig {
  host: string
  port: number
  publicUrl: string | null
  databasePath: string
  corsOrigins: string[] | '*'
}

export type RuntimeExecutionMode = 'local' | 'sandbox'

export interface RuntimeSecurityConfig {
  executionMode: RuntimeExecutionMode
  unsafeLocalRuntimeAllowed: boolean
  unsafeBypassAllowed: boolean
  sandboxImage: string
  sandboxModelNetwork: string
  sandboxGatewayContainer: string
  sandboxWorkspaceQuotaCommand: string
  gvisorRuntime: string
  modelGatewayUrl: string
  modelGatewayCaCert: string
  modelProviderAllowedHosts: string[]
  publicNetworkEnabled?: boolean
}

export const SERVER_NATIVE_EXECUTION_DISABLED = '尚未配置受保护的执行环境。请由智能体拥有者在群成员中开启“在本机执行”，或由管理员配置服务器沙箱。'

/** The container PID budget includes gVisor runtime threads on large hosts. */
export function readCloudToolsPidsLimit(env: NodeJS.ProcessEnv = process.env): number {
  const value = env.SYNBEAT_CLOUD_TOOLS_PIDS_LIMIT?.trim()
  if (!value) return 512
  const limit = Number(value)
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(limit) || limit < 256 || limit > 4096) {
    throw new Error('SYNBEAT_CLOUD_TOOLS_PIDS_LIMIT must be an integer between 256 and 4096.')
  }
  return limit
}

/** Development is not an execution permission. Native Hub tools require explicit opt-in. */
export function assertServerNativeExecutionAllowed(config = readRuntimeSecurityConfig()): void {
  if (config.executionMode !== 'local' || !config.unsafeLocalRuntimeAllowed) {
    throw new Error(SERVER_NATIVE_EXECUTION_DISABLED)
  }
}

export function readRuntimeSecurityConfig(env: NodeJS.ProcessEnv = process.env): RuntimeSecurityConfig {
  const configured = String(env.SYNBEAT_RUNTIME_EXECUTION_MODE || '').trim()
  const executionMode = (configured || 'local') as RuntimeExecutionMode
  if (executionMode !== 'local' && executionMode !== 'sandbox') {
    throw new Error(`Invalid SYNBEAT_RUNTIME_EXECUTION_MODE: ${configured}`)
  }
  // Windows cmd `set VAR=true && ...` leaves a trailing space in the value;
  // booleans must not fail silently because of it.
  const booleanEnv = (value: string | undefined) => String(value ?? '').trim() === 'true'
  return {
    executionMode,
    unsafeLocalRuntimeAllowed: booleanEnv(env.SYNBEAT_ALLOW_UNSAFE_LOCAL_RUNTIME),
    unsafeBypassAllowed: String(env.NODE_ENV ?? '').trim() !== 'production' && booleanEnv(env.SYNBEAT_ALLOW_UNSAFE_BYPASS),
    sandboxImage: String(env.SYNBEAT_RUNTIME_IMAGE || '').trim(),
    sandboxModelNetwork: String(env.SYNBEAT_SANDBOX_MODEL_NETWORK || '').trim(),
    sandboxGatewayContainer: String(env.SYNBEAT_SANDBOX_GATEWAY_CONTAINER || '').trim(),
    sandboxWorkspaceQuotaCommand: String(env.SYNBEAT_SANDBOX_WORKSPACE_QUOTA_COMMAND || '').trim(),
    gvisorRuntime: String(env.SYNBEAT_GVISOR_RUNTIME || 'runsc').trim(),
    modelGatewayUrl: String(env.SYNBEAT_MODEL_GATEWAY_URL || '').trim().replace(/\/$/, ''),
    modelGatewayCaCert: String(env.SYNBEAT_MODEL_GATEWAY_CA_CERT || '').trim(),
    modelProviderAllowedHosts: String(env.SYNBEAT_MODEL_PROVIDER_ALLOWED_HOSTS || '').split(',').map((value) => value.trim().toLowerCase()).filter(Boolean),
    publicNetworkEnabled: booleanEnv(env.SYNBEAT_SANDBOX_PUBLIC_NETWORK),
  }
}

export function validateSandboxRuntimeConfig(config: RuntimeSecurityConfig, production = process.env.NODE_ENV === 'production'): void {
  if (config.executionMode !== 'sandbox') return
  if (!/@sha256:[a-f0-9]{64}$/i.test(config.sandboxImage)) {
    throw new Error('SYNBEAT_RUNTIME_IMAGE must be an OCI image pinned by sha256 digest.')
  }
  if (!config.sandboxModelNetwork && !config.sandboxGatewayContainer) {
    throw new Error('SYNBEAT_SANDBOX_MODEL_NETWORK or SYNBEAT_SANDBOX_GATEWAY_CONTAINER is required for sandbox execution.')
  }
  if (!/^runsc(?:[-_.][a-z0-9]+)*$/i.test(config.gvisorRuntime)) {
    throw new Error('SYNBEAT_GVISOR_RUNTIME must name a registered gVisor runsc runtime; runc is forbidden.')
  }
  let gateway: URL
  try { gateway = new URL(config.modelGatewayUrl) } catch { throw new Error('SYNBEAT_MODEL_GATEWAY_URL must be a valid absolute URL.') }
  if (gateway.protocol !== 'https:' && !(production === false && gateway.protocol === 'http:' && gateway.hostname === '127.0.0.1')) {
    throw new Error('SYNBEAT_MODEL_GATEWAY_URL must use HTTPS (development permits http://127.0.0.1).')
  }
  if (config.publicNetworkEnabled && (!config.sandboxGatewayContainer || gateway.protocol !== 'https:' || !isAbsolute(config.modelGatewayCaCert))) {
    throw new Error('Public network requires a per-Run gateway, HTTPS and an absolute gateway CA path.')
  }
  if (production && config.modelProviderAllowedHosts.length === 0) {
    throw new Error('SYNBEAT_MODEL_PROVIDER_ALLOWED_HOSTS is required for sandbox execution in production.')
  }
  if (production && !config.sandboxGatewayContainer) {
    throw new Error('SYNBEAT_SANDBOX_GATEWAY_CONTAINER is required for per-Run network isolation in production.')
  }
  if (production && (!config.modelGatewayCaCert || !isAbsolute(config.modelGatewayCaCert))) {
    throw new Error('SYNBEAT_MODEL_GATEWAY_CA_CERT must be an absolute CA certificate path in production.')
  }
  if (production && (!config.sandboxWorkspaceQuotaCommand || !isAbsolute(config.sandboxWorkspaceQuotaCommand))) {
    throw new Error('SYNBEAT_SANDBOX_WORKSPACE_QUOTA_COMMAND must be an absolute executable path in production.')
  }
}

export function isAllowedModelProviderHost(hostname: string, config: RuntimeSecurityConfig): boolean {
  const host = hostname.toLowerCase()
  return config.modelProviderAllowedHosts.length === 0 || config.modelProviderAllowedHosts.some((entry) => (
    entry.startsWith('*.') ? host.endsWith(entry.slice(1)) && host !== entry.slice(2) : host === entry
  ))
}

/** Advertise the new picker only after the operator configures its execution path. */
export function cloudPermissionModesAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    const config = readRuntimeSecurityConfig(env)
    if (config.executionMode !== 'sandbox' || !config.publicNetworkEnabled) return false
    validateSandboxRuntimeConfig(config, env.NODE_ENV === 'production')
    return true
  } catch { return false }
}

function parsePort(value: string | undefined): number {
  const port = Number(value || 8000)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid Hub port: ${value}`)
  }
  return port
}

function normalizePublicUrl(value: string | undefined): string | null {
  const raw = String(value || '').trim()
  if (!raw) return null
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) && !/^https?:\/\//i.test(raw)) throw new Error('Hub public URL must use http or https.')
  const withProtocol = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`
  const url = new URL(withProtocol)
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Hub public URL must use http or https.')
  url.hash = ''
  url.search = ''
  return url.toString().replace(/\/$/, '')
}

/**
 * Single deployment knob for the central Hub. The Hub is a standalone service
 * (accounts, shared workspaces, catalog, audit) that desktop/web clients
 * connect to — its data must live in one operator-owned directory, never
 * inside a source checkout. When `HUB_DATA_DIR` is set, every store (database,
 * blobs, workspaces, knowledge, schedules) defaults under it; the individual
 * `HUB_*`/`SYNBEAT_*` variables still win over the derived defaults, and the
 * scattered dev defaults apply only when nothing is configured.
 */
export function hubDataDir(env: NodeJS.ProcessEnv = process.env): string | null {
  const configured = String(env.HUB_DATA_DIR || env.SYNBEAT_DATA_DIR || '').trim()
  return configured ? resolve(process.cwd(), configured) : null
}

/** Derived store location under HUB_DATA_DIR, or null when it is unset. */
export function hubDataSubdir(sub: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const dir = hubDataDir(env)
  return dir ? join(dir, sub) : null
}

export function readHubServerConfig(env: NodeJS.ProcessEnv = process.env): HubServerConfig {
  const databaseInput = env.HUB_DB_PATH || env.SYNBEAT_DB_PATH
  const databasePath = databaseInput
    ? resolve(process.cwd(), databaseInput)
    : hubDataSubdir('synbeat.db', env) ?? fileURLToPath(new URL('../../../data/synbeat.db', import.meta.url))
  const corsInput = String(env.SYNBEAT_HUB_CORS_ORIGINS || '*').trim()
  return {
    host: String(env.SYNBEAT_HUB_HOST || env.HOST || '127.0.0.1').trim(),
    port: parsePort(env.SYNBEAT_HUB_PORT || env.PORT),
    publicUrl: normalizePublicUrl(env.SYNBEAT_HUB_PUBLIC_URL || env.HUB_PUBLIC_URL),
    databasePath,
    corsOrigins: corsInput === '*' ? '*' : corsInput.split(',').map((item) => item.trim()).filter(Boolean),
  }
}

export function validateHubProductionConfig(env: NodeJS.ProcessEnv = process.env): void {
  if (env.NODE_ENV !== 'production') return
  if (!String(env.HUB_SECRET_KEY || env.SYNBEAT_SECRET_KEY || '').trim()) {
    throw new Error('HUB_SECRET_KEY is required in production.')
  }
  if (!String(env.HUB_ADMIN_PASSWORD || '').trim()) {
    throw new Error('HUB_ADMIN_PASSWORD is required in production.')
  }
  if (!String(env.SYNBEAT_RUN_GRANT_PRIVATE_KEY || '').trim()) {
    throw new Error('SYNBEAT_RUN_GRANT_PRIVATE_KEY is required in production.')
  }
  if (!String(env.SYNBEAT_RUNTIME_EXECUTION_MODE || '').trim()) {
    throw new Error('SYNBEAT_RUNTIME_EXECUTION_MODE must be explicitly set in production.')
  }
  const runtime = readRuntimeSecurityConfig(env)
  if (runtime.executionMode === 'local' && !runtime.unsafeLocalRuntimeAllowed) {
    throw new Error('Local runtime execution in production requires SYNBEAT_ALLOW_UNSAFE_LOCAL_RUNTIME=true.')
  }
  validateSandboxRuntimeConfig(runtime, true)
  if (runtime.publicNetworkEnabled && !readHubServerConfig(env).publicUrl) throw new Error('SYNBEAT_HUB_PUBLIC_URL is required when public network is enabled, to protect the Hub public address.')
}
