import { afterEach, describe, expect, it, vi } from 'vitest'
import { apply } from './dsh-native-memory.js'
import { piNativeTools } from '../adapters/pi-native-tools.js'
import { nativeToolRequest,nativeMcpRequest } from './native-tool-client.js'
import { SynBeatNative } from './opencode-native-plugin.js'

vi.mock('./native-tool-client.js', () => ({ nativeToolRequest: vi.fn(), nativeFileRequest: vi.fn(),nativeMcpRequest:vi.fn() }))
vi.mock('./native-model-fetch.js',()=>({installNativeModelFetch:vi.fn()}))
vi.mock('node:fs',async original=>({...await original<typeof import('node:fs')>(),writeFileSync:vi.fn()}))
afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks() })
describe('native memory tools across Harnesses', () => {
  it('exposes OpenCode MCP only when enabled and preserves session, message and call identity',async()=>{
    vi.stubEnv('HOME','/fixture');vi.stubEnv('SYNBEAT_NATIVE_MCP','0')
    expect((await SynBeatNative({} as any)).tool?.synbeat_mcp).toBeUndefined()
    vi.stubEnv('SYNBEAT_NATIVE_MCP','1')
    const plugin=await SynBeatNative({} as any),signal=new AbortController().signal,input={action:'servers' as const}
    vi.mocked(nativeMcpRequest).mockResolvedValue('{"status":"completed"}')
    await plugin.tool!.synbeat_mcp.execute(input,{sessionID:'session',messageID:'message',callID:'call',abort:signal} as any)
    expect(nativeMcpRequest).toHaveBeenCalledWith(input,['session','message','call'],signal)
  })
  it('routes enabled Pi and DSH MCP tools through the host with stable native IDs',async()=>{
    vi.stubEnv('SYNBEAT_EXECUTOR_LOCAL_WORKSPACE','/workspace');vi.stubEnv('SYNBEAT_NATIVE_MCP','1')
    const tools:any[]=[],signal=new AbortController().signal,input={action:'servers'}
    apply({tools:{register:value=>tools.push(value)}})
    vi.mocked(nativeMcpRequest).mockResolvedValue('{"status":"completed"}')
    await tools.find(t=>t.name==='mcp').execute(input,{agent:{id:'dsh-session'},callId:'call',signal})
    expect(nativeMcpRequest).toHaveBeenCalledWith(input,['dsh-session','call'],signal)
    const registered:any[]=[],extension=piNativeTools('/workspace','request',true,true)
    const factory=typeof extension==='function'?extension:extension.factory
    factory({registerTool:(tool:unknown)=>registered.push(tool)} as any)
    await registered.find(t=>t.name==='mcp').execute('pi-call',input,signal)
    expect(nativeMcpRequest).toHaveBeenCalledWith(input,['pi-call'],signal)
  })
  it('keeps DSH group review receipts distinct from a saved memory', async () => {
    vi.stubEnv('SYNBEAT_EXECUTOR_LOCAL_WORKSPACE', '/workspace')
    let tool: any
    apply({ tools: { register: value => { tool = value } } })
    const signal = new AbortController().signal
    vi.mocked(nativeToolRequest).mockResolvedValue({ status: 'pending_review' } as any)
    expect(await tool.execute({ action: 'remember', scope: 'agent', content: 'fact' }, { signal })).toContain('pending_review')
    expect(nativeToolRequest).toHaveBeenCalledWith({ operation: 'memory', input: { action: 'remember', scope: 'agent', content: 'fact' } }, signal)
    vi.stubEnv('SYNBEAT_EXECUTOR_LOCAL_WORKSPACE', '')
    expect(() => apply({ tools: { register() {} } })).toThrow('grant')
  })
  it('registers the same memory operation in Pi and propagates host errors', async () => {
    const tools: any[] = []
    const extension = piNativeTools('/workspace', 'request')
    const factory = typeof extension === 'function' ? extension : extension.factory
    factory({ registerTool: (tool: unknown) => tools.push(tool) } as any)
    const tool = tools.find(item => item.name === 'memory')
    expect(tool).toBeDefined()
    vi.mocked(nativeToolRequest).mockRejectedValue(new Error('stale memory version'))
    await expect(tool.execute('id', { action: 'forget', scope: 'agent', old_text: 'fact', expected_version: 1 }, new AbortController().signal)).rejects.toThrow('stale memory version')
  })
})
