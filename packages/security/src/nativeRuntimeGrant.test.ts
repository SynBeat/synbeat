import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { NativeRuntimeRunGrant, SignedRunGrant } from '@synbeat/types'
import { canonicalJson, runGrantPublicKeyPem, nativeRuntimeGrantBoundary, nativeRuntimeInstructionsDigest, nativeRuntimeRequestDigest, signNativeRuntimeRunGrant, verifyNativeRuntimeRunGrant, verifySignedRunGrant } from './index.js'

const pair = generateKeyPairSync('ed25519')
const privateKey = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
const publicKey = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString()
const now = Date.parse('2026-11-20T00:00:00.000Z')
const payload = (): NativeRuntimeRunGrant => ({
  version: 1, kind: 'native-runtime', organizationId: 'org', ownerUserId: 1, nodeId: 'node', nodeEpoch: 'epoch',
  connectionId: 'connection', bindingRevision: 1, credentialGeneration: 1, agentId: 'agent', systemSessionId: 'session',
  runId: 'run', workspaceRef: 'workspace', permissionMode: 'workspace-write', harness: 'codex',
  runtimeVersion: '0.163.0-alpha.10.2', binaryDigest: 'a'.repeat(64), permissionProfileId: 'synbeat_project',
  permissionProfileDigest: 'b'.repeat(64), nativeModelId: 'native-model',
  instructionsDigest: nativeRuntimeInstructionsDigest('instructions'), requestDigest: nativeRuntimeRequestDigest('hello'),
  issuedAt: new Date(now).toISOString(), expiresAt: new Date(now + 30_000).toISOString(),
})
describe('managed grant keys', () => {
  it.each(['development', 'production'])('requires a configured key in %s', NODE_ENV => {
    expect(() => runGrantPublicKeyPem({ NODE_ENV })).toThrow('SYNBEAT_RUN_GRANT_PUBLIC_KEY')
    expect(runGrantPublicKeyPem({ NODE_ENV, SYNBEAT_RUN_GRANT_PRIVATE_KEY: privateKey })).toBe(publicKey)
  })
  it('uses a process-local test fixture when Vitest runs without a configured key', () => {
    expect(runGrantPublicKeyPem({})).toBe(runGrantPublicKeyPem({}))
    expect(runGrantPublicKeyPem({})).not.toBe(publicKey)
  })
})

describe('native task grants', () => {
  it('requires an explicit issuer and verifies only its key, scope and lease', () => {
    const grant = payload()
    expect(() => signNativeRuntimeRunGrant(grant, {})).toThrow('explicit')
    const signed = signNativeRuntimeRunGrant(grant, { SYNBEAT_RUN_GRANT_PRIVATE_KEY: privateKey })
    grant.nativeModelId = 'changed after signing'
    expect(verifyNativeRuntimeRunGrant(signed, publicKey, now)).toBe(true)
    expect(verifyNativeRuntimeRunGrant(signed, publicKey, now - 1)).toBe(false)
    expect(verifyNativeRuntimeRunGrant(signed, publicKey, now + 30_000)).toBe(false)
    expect(verifyNativeRuntimeRunGrant(signed, '', now)).toBe(false)
    expect(verifyNativeRuntimeRunGrant({ ...signed, extra: 'ignored?' }, publicKey, now)).toBe(false)
    expect(verifyNativeRuntimeRunGrant({ ...signed, payload: { ...signed.payload, nodeEpoch: 'other' } }, publicKey, now)).toBe(false)
  })
  it.each([
    { expiresAt: new Date(now + 60_001).toISOString() }, { expiresAt: new Date(now).toISOString() },
    { ownerUserId: 0 }, { credentialGeneration: 0 }, { bindingRevision: 0 }, { harness: 'pi' },
    { permissionMode: 'bypass' }, { binaryDigest: 'not-a-digest' }, { permissionProfileId: '../profile' },
    { issuedAt: 'today' }, { workspacePath: '/private/home' }, { nativeModelId: '' }, { kind: 'managed' },
  ])('rejects malformed or broad authority: %j', changes => {
    expect(() => signNativeRuntimeRunGrant({ ...payload(), ...changes } as NativeRuntimeRunGrant, { SYNBEAT_RUN_GRANT_PRIVATE_KEY: privateKey })).toThrow()
  })
  it('does not allow signatures to cross the native and managed grant domains', () => {
    const value = payload()
    const native = signNativeRuntimeRunGrant(value, { SYNBEAT_RUN_GRANT_PRIVATE_KEY: privateKey })
    expect(verifySignedRunGrant(native as unknown as SignedRunGrant, { SYNBEAT_RUN_GRANT_PUBLIC_KEY: publicKey }, new Date(now))).toBe(false)
    const payloadDigest = createHash('sha256').update(canonicalJson(value)).digest('hex')
    const managedSignature = sign(null, Buffer.from(payloadDigest, 'hex'), privateKey).toString('base64url')
    expect(verifyNativeRuntimeRunGrant({ payload: value, payloadDigest, signature: managedSignature }, publicKey, now)).toBe(false)
  })
  it('allows only timestamps to rotate within the same task boundary', () => {
    const grant = payload(), boundary = nativeRuntimeGrantBoundary(grant)
    expect(nativeRuntimeGrantBoundary({ ...grant, issuedAt: new Date(now + 1).toISOString(), expiresAt: new Date(now + 30_001).toISOString() })).toBe(boundary)
    for (const change of [{ runId: 'other' }, { nodeEpoch: 'other' }, { nativeModelId: 'other' }, { bindingRevision: 2 }, { requestDigest: nativeRuntimeRequestDigest('different') }]) expect(nativeRuntimeGrantBoundary({ ...grant, ...change })).not.toBe(boundary)
    expect(nativeRuntimeRequestDigest('hello')).not.toBe(nativeRuntimeInstructionsDigest('hello'))
  })
})
