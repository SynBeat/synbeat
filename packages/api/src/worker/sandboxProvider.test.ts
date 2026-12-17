import type { RunGrantV1 } from '@synbeat/types'
import { describe, expect, it } from 'vitest'
import { signRunGrant } from '../security/runGrant.js'
import { validateSandboxLaunchSpec } from './sandboxProvider.js'

const env = { SYNBEAT_RUN_GRANT_SECRET: 'test-secret' } as NodeJS.ProcessEnv
const digest = 'a'.repeat(64)

function payload(): RunGrantV1 {
  return {
    version: 1, organizationId: 'org', workspaceId: 'workspace', agentId: 'agent',
    systemSessionId: 'session', runId: 'run', attempt: 1, harness: 'pi', permissionMode: 'workspace-write',
    workspace: { access: 'write', mountPath: '/workspace' },
    skills: [{ id: 'skill', version: '1', sha256: digest }],
    network: { mode: 'model-only', allowedDomains: [] }, secrets: [],
    limits: { cpu: 2, memoryMb: 2048, diskMb: 4096, pids: 256, timeoutSeconds: 60 },
    policyDecisionId: 'policy', issuedAt: '2026-01-01T00:00:00.000Z', expiresAt: '2026-01-01T00:01:00.000Z',
  }
}

describe('sandbox provider boundary', () => {
  it('binds input snapshots by digest and refuses unsigned, mismatched or writable projections',()=>{
    const grant=signRunGrant({...payload(),skills:[],workInputs:{sha256:digest,mountPath:'/inputs'}},env)
    const spec={grant,image:`runtime@sha256:${digest}`,workspaceSource:'/workspace',skillSources:[],workInputSource:{sha256:digest,source:'/srv/input'}}
    const now=new Date('2026-01-01T00:00:30.000Z')
    expect(()=>validateSandboxLaunchSpec(spec,env,now)).not.toThrow()
    expect(()=>validateSandboxLaunchSpec({...spec,workInputSource:undefined},env,now)).toThrow('input projection')
    expect(()=>validateSandboxLaunchSpec({...spec,workInputSource:{...spec.workInputSource,sha256:'b'.repeat(64)}},env,now)).toThrow('input projection')
    expect(()=>validateSandboxLaunchSpec({...spec,grant:signRunGrant({...grant.payload,workInputs:undefined},env)},env,now)).toThrow('input projection')
    for(const workInputs of [{sha256:digest,mountPath:'/workspace'},{sha256:digest,mountPath:'/inputs',access:'write'},{sha256:'invalid',mountPath:'/inputs'}])
      expect(()=>signRunGrant({...grant.payload,workInputs} as RunGrantV1,env)).toThrow('read-only mount')
    expect(()=>signRunGrant({...grant.payload,teamWorkspace:{access:'read',mountPath:'/team'}},env)).toThrow('private')
  })
  it('accepts only a signed grant, digest-pinned image, and exact Skill projection', () => {
    const grant = signRunGrant(payload(), env)
    expect(() => validateSandboxLaunchSpec({
      grant,
      image: `registry.example/synbeat-runtime@sha256:${'b'.repeat(64)}`,
      workspaceSource: 'C:\\workspaces\\workspace',
      skillSources: [{ id: 'skill', version: '1', sha256: digest, source: 'C:\\skills\\digest' }],
    }, env, new Date('2026-01-01T00:00:30.000Z'))).not.toThrow()
  })

  it('rejects mutable images and extra Skill projections', () => {
    const grant = signRunGrant(payload(), env)
    const base = { grant, workspaceSource: '/workspaces/workspace', skillSources: [{ id: 'skill', version: '1', sha256: digest, source: '/skills/digest' }] }
    expect(() => validateSandboxLaunchSpec({ ...base, image: 'synbeat-runtime:latest' }, env, new Date('2026-01-01T00:00:30.000Z'))).toThrow('pinned')
    expect(() => validateSandboxLaunchSpec({
      ...base, image: `synbeat-runtime@sha256:${'b'.repeat(64)}`,
      skillSources: [...base.skillSources, { id: 'extra', version: '1', sha256: digest, source: '/skills/extra' }],
    }, env, new Date('2026-01-01T00:00:30.000Z'))).toThrow('does not match')
  })

  it('allows shared artifact hashes only when they resolve to the same host directory', () => {
    const skills = [...payload().skills, { id: 'second', version: '1', sha256: digest }]
    const spec = {
      grant: signRunGrant({ ...payload(), skills }, env),
      image: `synbeat-runtime@sha256:${'b'.repeat(64)}`,
      workspaceSource: '/workspace-source',
      skillSources: skills.map(skill => ({ ...skill, source: '/skills/digest' })),
    }
    const now = new Date('2026-01-01T00:00:30.000Z')
    expect(() => validateSandboxLaunchSpec(spec, env, now)).not.toThrow()
    expect(() => validateSandboxLaunchSpec({ ...spec, skillSources: [spec.skillSources[0], { ...spec.skillSources[1], source: '/skills/another' }] }, env, now)).toThrow()
  })

  it('requires the signed Team Workspace projection and host mount to agree', () => {
    const signedPayload = { ...payload(), teamWorkspace: { access: 'read' as const, mountPath: '/team' as const } }
    const grant = signRunGrant(signedPayload, env)
    const spec = {
      grant,
      image: `synbeat-runtime@sha256:${'b'.repeat(64)}`,
      workspaceSource: '/task-space',
      teamWorkspaceSource: '/team-space',
      skillSources: [{ id: 'skill', version: '1', sha256: digest, source: '/skills/digest' }],
    }
    expect(() => validateSandboxLaunchSpec(spec, env, new Date('2026-01-01T00:00:30.000Z'))).not.toThrow()
    expect(() => validateSandboxLaunchSpec({ ...spec, teamWorkspaceSource: undefined }, env, new Date('2026-01-01T00:00:30.000Z')))
      .toThrow('does not match')
    const wrongMount = signRunGrant({ ...signedPayload, teamWorkspace: { access: 'read', mountPath: '/workspace' as '/team' } }, env)
    expect(() => validateSandboxLaunchSpec({ ...spec, grant: wrongMount }, env, new Date('2026-01-01T00:00:30.000Z')))
      .toThrow('read-only at /team')
  })
})
