import type { HarnessConfig } from '@synbeat/types'

export interface DshRuntimeConfig {
  mode?: string
  provider?: string
  model?: string
  profile?: string
  processCwd?: string
  dshBin?: string
  dshHome?: string
  patches?: string[]
}

function configuredString(config: HarnessConfig, key: string, fallback: string | undefined): string | undefined {
  const value = config[key]
  if (typeof value === 'string' && value.trim()) return value.trim()
  return fallback
}

/** Resolve DSH's packaged runtime locations without making simulation implicit. */
export function resolveDshRuntimeConfig(config: HarnessConfig, environment: NodeJS.ProcessEnv = process.env): DshRuntimeConfig {
  return {
    mode: typeof config.mode === 'string' ? config.mode : undefined,
    provider: configuredString(config, 'provider', undefined),
    model: configuredString(config, 'model', undefined),
    profile: configuredString(config, 'profile', environment.SYNBEAT_DSH_PROFILE),
    processCwd: configuredString(config, 'processCwd', environment.SYNBEAT_DSH_CWD),
    dshBin: configuredString(config, 'dshBin', environment.SYNBEAT_DSH_BIN),
    dshHome: configuredString(config, 'dshHome', environment.SYNBEAT_DSH_HOME),
    patches: Array.isArray(config.patches) ? config.patches.filter((value): value is string => typeof value === 'string' && value.trim().length > 0) : undefined,
  }
}
