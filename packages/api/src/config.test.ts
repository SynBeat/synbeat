import { describe, expect, it } from 'vitest'
import { resolve } from 'node:path'
import { cloudPermissionModesAvailable, hubDataDir, hubDataSubdir, readHubServerConfig, readRuntimeSecurityConfig, validateHubProductionConfig, validateSandboxRuntimeConfig } from './config.js'

describe('Hub server configuration', () => {
  it('accepts a LAN address and legacy database variable', () => {
    expect(readHubServerConfig({
      SYNBEAT_HUB_HOST: '0.0.0.0',
      SYNBEAT_HUB_PORT: '3000',
      SYNBEAT_HUB_PUBLIC_URL: '10.10.20.15:3000/',
      HUB_DB_PATH: './data/company.db',
      SYNBEAT_HUB_CORS_ORIGINS: 'http://localhost:5173,tauri://localhost',
    })).toMatchObject({
      host: '0.0.0.0',
      port: 3000,
      publicUrl: 'http://10.10.20.15:3000',
      corsOrigins: ['http://localhost:5173', 'tauri://localhost'],
    })
  })

  it('derives every store from a single HUB_DATA_DIR', () => {
    expect(hubDataDir({})).toBeNull()
    expect(hubDataSubdir('blobs', {})).toBeNull()
    expect(hubDataDir({ HUB_DATA_DIR: '/srv/synbeat' })).toBe(resolve('/srv/synbeat'))
    expect(hubDataSubdir('blobs', { SYNBEAT_DATA_DIR: '/srv/synbeat' })).toBe(resolve('/srv/synbeat', 'blobs'))
    expect(readHubServerConfig({ HUB_DATA_DIR: '/srv/synbeat' }).databasePath).toBe(resolve('/srv/synbeat', 'synbeat.db'))
  })

  it('rejects unsafe production defaults and invalid ports', () => {
    expect(() => validateHubProductionConfig({ NODE_ENV: 'production' })).toThrow('HUB_SECRET_KEY')
    expect(() => validateHubProductionConfig({ NODE_ENV: 'production', HUB_SECRET_KEY: 'secret' })).toThrow('HUB_ADMIN_PASSWORD')
    expect(() => validateHubProductionConfig({
      NODE_ENV: 'production', HUB_SECRET_KEY: 'secret', HUB_ADMIN_PASSWORD: 'admin',
    })).toThrow('SYNBEAT_RUN_GRANT_PRIVATE_KEY')
    expect(() => validateHubProductionConfig({
      NODE_ENV: 'production', HUB_SECRET_KEY: 'secret', HUB_ADMIN_PASSWORD: 'admin', SYNBEAT_RUN_GRANT_PRIVATE_KEY: 'private',
    })).toThrow('SYNBEAT_RUNTIME_EXECUTION_MODE')
    expect(() => validateHubProductionConfig({
      NODE_ENV: 'production', HUB_SECRET_KEY: 'secret', HUB_ADMIN_PASSWORD: 'admin', SYNBEAT_RUN_GRANT_PRIVATE_KEY: 'private', SYNBEAT_RUNTIME_EXECUTION_MODE: 'local',
    })).toThrow('SYNBEAT_ALLOW_UNSAFE_LOCAL_RUNTIME')
    expect(() => validateHubProductionConfig({
      NODE_ENV: 'production', HUB_SECRET_KEY: 'secret', HUB_ADMIN_PASSWORD: 'admin', SYNBEAT_RUN_GRANT_PRIVATE_KEY: 'private',
      SYNBEAT_RUNTIME_EXECUTION_MODE: 'local', SYNBEAT_ALLOW_UNSAFE_LOCAL_RUNTIME: 'true',
    })).not.toThrow()
    expect(() => readHubServerConfig({ SYNBEAT_HUB_PORT: '70000' })).toThrow('Invalid Hub port')
  })

  it('keeps bypass development-only and rejects unknown execution modes', () => {
    expect(readRuntimeSecurityConfig({ SYNBEAT_ALLOW_UNSAFE_BYPASS: 'true' }).unsafeBypassAllowed).toBe(true)
    expect(readRuntimeSecurityConfig({ NODE_ENV: 'production', SYNBEAT_ALLOW_UNSAFE_BYPASS: 'true' }).unsafeBypassAllowed).toBe(false)
    expect(readRuntimeSecurityConfig({ SYNBEAT_ALLOW_UNSAFE_BYPASS: 'true ' }).unsafeBypassAllowed).toBe(true)
    expect(() => readRuntimeSecurityConfig({ SYNBEAT_RUNTIME_EXECUTION_MODE: 'vm' })).toThrow('Invalid SYNBEAT_RUNTIME_EXECUTION_MODE')
  })

  it('requires a digest-pinned image, isolated network and HTTPS gateway for sandbox execution', () => {
    const valid = readRuntimeSecurityConfig({
      SYNBEAT_RUNTIME_EXECUTION_MODE: 'sandbox',
      SYNBEAT_RUNTIME_IMAGE: `registry.example/runtime@sha256:${'a'.repeat(64)}`,
      SYNBEAT_SANDBOX_MODEL_NETWORK: 'synbeat-model-only',
      SYNBEAT_SANDBOX_GATEWAY_CONTAINER: 'synbeat-model-gateway',
      SYNBEAT_SANDBOX_WORKSPACE_QUOTA_COMMAND: '/usr/local/libexec/synbeat-workspace-quota',
      SYNBEAT_GVISOR_RUNTIME: 'runsc',
      SYNBEAT_MODEL_GATEWAY_URL: 'https://model-gateway.internal/api/internal/model-gateway/',
      SYNBEAT_MODEL_GATEWAY_CA_CERT: '/etc/synbeat/gateway-ca.crt',
      SYNBEAT_MODEL_PROVIDER_ALLOWED_HOSTS: 'api.openai.com,*.trusted.example',
    })
    expect(() => validateSandboxRuntimeConfig(valid, true)).not.toThrow()
    expect(valid.modelGatewayUrl).toBe('https://model-gateway.internal/api/internal/model-gateway')
    const enabled = { ...valid, publicNetworkEnabled: true }
    expect(() => validateSandboxRuntimeConfig(enabled, true)).not.toThrow()
    expect(() => validateSandboxRuntimeConfig({ ...enabled, sandboxGatewayContainer: '' }, false)).toThrow('per-Run gateway')
    expect(() => validateSandboxRuntimeConfig({ ...enabled, modelGatewayCaCert: '' }, false)).toThrow('absolute gateway CA')
    expect(cloudPermissionModesAvailable({ SYNBEAT_RUNTIME_EXECUTION_MODE: 'local', SYNBEAT_SANDBOX_PUBLIC_NETWORK: 'true' })).toBe(false)
    expect(() => validateSandboxRuntimeConfig({ ...valid, sandboxImage: 'registry.example/runtime:latest' }, true)).toThrow('pinned')
    expect(() => validateSandboxRuntimeConfig({ ...valid, modelGatewayUrl: 'http://model-gateway.internal' }, true)).toThrow('HTTPS')
    expect(() => validateSandboxRuntimeConfig({ ...valid, modelProviderAllowedHosts: [] }, true)).toThrow('ALLOWED_HOSTS')
    expect(() => validateSandboxRuntimeConfig({ ...valid, gvisorRuntime: 'runc' }, true)).toThrow('runc is forbidden')
    expect(() => validateSandboxRuntimeConfig({ ...valid, sandboxGatewayContainer: '' }, true)).toThrow('GATEWAY_CONTAINER')
    expect(() => validateSandboxRuntimeConfig({ ...valid, modelGatewayCaCert: '' }, true)).toThrow('GATEWAY_CA_CERT')
    expect(() => validateSandboxRuntimeConfig({ ...valid, sandboxWorkspaceQuotaCommand: 'quota-helper' }, true)).toThrow('absolute executable path')
  })
})
