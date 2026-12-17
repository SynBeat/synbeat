import { describe, expect, it } from 'vitest'
import { normalizeWorkerHubUrl, parseWorkerWorkspaceMounts, requireWorkerToken } from './config.js'

describe('Worker configuration', () => {
  it('fails fast when the Worker token is missing', () => {
    expect(() => requireWorkerToken(undefined)).toThrow('SYNBEAT_WORKER_TOKEN is required')
    expect(() => requireWorkerToken('   ')).toThrow('SYNBEAT_WORKER_TOKEN is required')
    expect(requireWorkerToken(' worker-token ')).toBe('worker-token')
  })

  it('normalizes a Hub address before the worker starts', () => {
    expect(normalizeWorkerHubUrl('10.10.20.15:3000/')).toBe('http://10.10.20.15:3000')
    expect(() => normalizeWorkerHubUrl('file:///tmp/hub')).toThrow('http or https')
  })

  it('keeps local paths in Worker-only Workspace mount configuration', () => {
    expect(parseWorkerWorkspaceMounts(JSON.stringify([{
      workspace_id: 'workspace-a', mount_key: 'alpha', local_path: '/private/project-a', label: 'Alpha', access_mode: 'write',
    }]))).toEqual([expect.objectContaining({ workspaceId: 'workspace-a', mountKey: 'alpha', localPath: '/private/project-a', label: 'Alpha' })])
    expect(() => parseWorkerWorkspaceMounts('[{"workspace_id":"a"}]')).toThrow('local_path')
  })
})
