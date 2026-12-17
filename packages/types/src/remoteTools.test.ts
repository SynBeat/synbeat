import { describe, expect, it } from 'vitest'
import { parseRemoteToolCall, parseRemoteToolResult, remoteToolCallJson } from './remoteTools.js'

export const fixtureScope = { organizationId: 'org', userId: 'user', agentId: 'agent', sessionId: 'session', runId: 'run', nodeId: 'node', nodeEpoch: 'epoch-1', consentId: 'consent', workspaceRef: 'workspace' }
const call = () => ({ version: 1, id: 'call', scope: { ...fixtureScope }, deadlineAt: Date.now() + 60_000, operation: { operation: 'read', path: 'note.txt' } })
describe('tool RPC contract', () => {
  it('distinguishes an acknowledged timeout from an uncertain result',()=>{
    const reply={version:1,id:'command',digest:'a'.repeat(64),status:'completed',output:'partial',timedOut:true}
    expect(parseRemoteToolResult(reply)).toEqual(reply)
    expect(()=>parseRemoteToolResult({...reply,status:'uncertain',output:undefined,error:'unknown'})).toThrow()
  })
  it('allows up to 30 minutes only for cloud workspace commands',()=>{
    const operation={operation:'command',scope:'workspace',command:'build',timeoutMs:1800000}
    const cloud={...call(),scope:{...fixtureScope,nodeId:'cloud-sandbox'},operation}
    expect(parseRemoteToolCall(cloud).operation).toEqual(operation)
    expect(()=>parseRemoteToolCall({...cloud,scope:fixtureScope})).toThrow()
    expect(()=>parseRemoteToolCall({...cloud,operation:{...operation,scope:'computer'}})).toThrow()
    expect(()=>parseRemoteToolCall({...cloud,operation:{...operation,timeoutMs:1800001}})).toThrow()
  })
  it('pins project memory reads to the root file and rejects partial or substituted reads',()=>{
    const input={...call(),operation:{operation:'read',path:'AGENTS.md',purpose:'project_memory'}}
    expect(parseRemoteToolCall(input).operation).toEqual(input.operation)
    for(const change of [{path:'../AGENTS.md'},{path:'nested/AGENTS.md'},{offset:1},{limit:100},{purpose:'other'}])expect(()=>parseRemoteToolCall({...input,operation:{...input.operation,...change}})).toThrow()
  })
  it('canonicalizes key order and detaches nested arguments', () => {
    const input = call(), parsed = parseRemoteToolCall(input)
    expect(remoteToolCallJson({ ...input, scope: Object.fromEntries(Object.entries(input.scope).reverse()) })).toBe(remoteToolCallJson(parsed))
    input.scope.consentId = 'changed'
    expect(parsed.scope.consentId).toBe('consent')
  })
  it.each([
    (v: any) => { v.version = 2 }, (v: any) => { v.apiKey = 'secret' },
    (v: any) => { v.operation.localPath = '/host' }, (v: any) => { v.operation.limit = -1 },
    (v: any) => { v.scope.nodeEpoch = 0 }, (v: any) => { v.scope.workspaceRef = '' },
    (v: any) => { v.operation = { operation: 'command', command: 'echo test', scope: 'full', timeoutMs: 1 } },
    (v: any) => { v.operation = { operation: 'write', path: 'a', content: '测'.repeat(1024 * 1024) } },
  ])('rejects unversioned authority, extra fields and invalid bounds', mutate => {
    const input = call(); mutate(input); expect(() => parseRemoteToolCall(input)).toThrow()
  })
  it('rejects handles, mismatched payloads and multibyte oversized output', () => {
    const result = { version: 1, id: 'call', digest: 'a'.repeat(64), status: 'completed', output: 'ok' }
    expect(parseRemoteToolResult(result)).toEqual(result)
    expect(() => parseRemoteToolResult({ ...result, localPath: '/device/file' })).toThrow()
    expect(() => parseRemoteToolResult({ ...result, error: 'mixed' })).toThrow()
    expect(() => parseRemoteToolResult({ ...result, output: '测'.repeat(400_000) })).toThrow()
  })
})
