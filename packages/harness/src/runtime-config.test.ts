import { describe, expect, it } from 'vitest'
import { resolveDshRuntimeConfig } from './runtime-config.js'

describe('resolveDshRuntimeConfig', () => {
  it('uses packaged runtime environment defaults without enabling simulation', () => {
    const config = resolveDshRuntimeConfig({ kind: 'dsh' }, {
      SYNBEAT_DSH_BIN: '/opt/synbeat/runtime/dsh/bin/dsh',
      SYNBEAT_DSH_HOME: '/opt/synbeat/runtime/dsh-home',
      SYNBEAT_DSH_PROFILE: 'acp',
      SYNBEAT_DSH_CWD: '/opt/synbeat/workspaces/default',
    })

    expect(config.dshBin).toBe('/opt/synbeat/runtime/dsh/bin/dsh')
    expect(config.dshHome).toBe('/opt/synbeat/runtime/dsh-home')
    expect(config.profile).toBe('acp')
    expect(config.processCwd).toBe('/opt/synbeat/workspaces/default')
    expect(config.mode).toBeUndefined()
  })

  it('lets explicit Agent configuration override deployment defaults', () => {
    const config = resolveDshRuntimeConfig({
      kind: 'dsh',
      dshBin: './runtime/dsh/bin/dsh',
      mode: 'simulated',
    }, {
      SYNBEAT_DSH_BIN: '/ignored/dsh',
    })

    expect(config.dshBin).toBe('./runtime/dsh/bin/dsh')
    expect(config.mode).toBe('simulated')
  })
})
