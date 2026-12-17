import { afterEach, expect, it, vi } from 'vitest'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import type { AgentConfig, RuntimeDriver } from '@synbeat/types'
import { PiAdapter } from '../../harness/src/adapters/pi.js'
import { RemoteToolClient, type RemoteToolExecutor } from '../../harness/src/remote-tool-client.js'
import { RemoteToolDaemon, RemoteToolDenied } from './remoteToolDaemon.js'
import { remoteToolExecutor } from './remoteToolExecutor.js'
import { PrivateStore } from './privateStore.js'

const fixtures = vi.hoisted(() => new Set<string>())
vi.mock('@synbeat/local-workspace', async original => {
  const module = await original<typeof import('@synbeat/local-workspace')>()
  const allowed = (path: string) => [...fixtures].some(root => { const part = relative(root, path); return !part || !isAbsolute(part) && part !== '..' && !part.startsWith('..\\') && !part.startsWith('../') })
  return { ...module, ensurePrivateDirectory: (path: string) => { if (allowed(path)) mkdirSync(path, { recursive: true }); else module.ensurePrivateDirectory(path) }, assertPrivateStorage: (path: string) => { if (!allowed(path)) module.assertPrivateStorage(path) } }
})
afterEach(() => {
  for (const root of fixtures) rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  fixtures.clear()
})

it.each(['adapter', 'worker'] as const)('runs the real Pi %s Loop with device-only tool execution and serialized RPC', async mode => {
  const root = mkdtempSync(join(tmpdir(), 'ax-loop-rpc-')); fixtures.add(root)
  const cloud = join(root, 'cloud'), device = join(root, 'device')
  mkdirSync(cloud); mkdirSync(device)
  writeFileSync(join(cloud, 'note.txt'), 'CLOUD_FILE_MUST_NOT_BE_READ')
  writeFileSync(join(device, 'note.txt'), 'DEVICE_CONTEXT_ONLY')
  const store = new PrivateStore(join(root, 'profile'))
  const scope = { organizationId: 'org', userId: 'user', agentId: 'agent', sessionId: 'session', runId: 'canonical-run', nodeId: 'node', nodeEpoch: 'epoch-1', consentId: 'consent', workspaceRef: 'opaque-device-workspace' }
  // This delegate represents the OS-sandbox process, restricted to generated
  // fixtures. Native Windows/macOS sandbox certification is a separate check.
  const sandboxFile = vi.fn(async (op: { operation: string; path?: string; content?: string }) => {
    const path = resolve(device, op.path || ''), part = relative(device, path)
    if (isAbsolute(part) || part === '..' || part.startsWith('..\\') || part.startsWith('../')) throw new Error('Fixture sandbox escape.')
    if (op.operation === 'read') return { base64: readFileSync(path).toString('base64') }
    if (op.operation === 'write') { writeFileSync(path, op.content!); return { output: 'Written on device.' } }
    throw new Error('Unexpected operation.')
  })
  const execute = remoteToolExecutor({ workspace: device, readOnly: false, readRoots: [], executable: process.execPath, sandboxFile })
  const daemon = new RemoteToolDaemon({ journal: store, authorize: async call => {
    if (JSON.stringify(call.scope) !== JSON.stringify(scope)) throw new RemoteToolDenied('Scope mismatch.')
    return { leaseUntil: Date.now() + 45_000, execute }
  } })
  const client = new RemoteToolClient(scope, Date.now() + 300_000, { execute: async (call, signal) => {
    const abort = () => { void daemon.cancel(call).catch(() => undefined) }
    signal?.addEventListener('abort', abort, { once: true })
    try { if (signal?.aborted) abort(); return JSON.parse(JSON.stringify(await daemon.dispatch(JSON.parse(JSON.stringify(call))))) }
    finally { signal?.removeEventListener('abort', abort) }
  } })
  let waitForAbort = false
  let remoteSignal: AbortSignal | undefined
  const remoteTools: RemoteToolExecutor = async (input, signal) => {
    expect(input.sessionId).toBe('session')
    if (waitForAbort) {
      if (!signal) throw new Error('Remote tool cancellation signal is missing.')
      signal.throwIfAborted()
      remoteSignal = signal
      return new Promise<{ output: string }>((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('Device operation stopped.')), { once: true }))
    }
    return client.execute(input.toolCallId, input.operation, signal)
  }
  const requests: any[] = []
  const server = createServer(async (request, response) => {
    let text = ''; for await (const chunk of request) text += chunk
    const body = JSON.parse(text); requests.push(body)
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const send = (type: string, value: Record<string, unknown>) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`)
    const step = requests.length
    send('message_start', { message: { id: `msg-${step}`, type: 'message', role: 'assistant', model: 'fixture', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } })
    send('content_block_start', { index: 0, content_block: step < 3 ? { type: 'tool_use', id: `tool-${step}`, name: step === 1 ? 'read' : 'write', input: {} } : { type: 'text', text: '' } })
    send('content_block_delta', { index: 0, delta: step < 3 ? { type: 'input_json_delta', partial_json: JSON.stringify(step === 1 ? { path: 'note.txt' } : { path: 'result.txt', content: 'DEVICE_WRITE_ONLY' }) } : { type: 'text_delta', text: 'Device task completed.' } })
    send('content_block_stop', { index: 0 })
    send('message_delta', { delta: { stop_reason: step < 3 ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } })
    send('message_stop', {}); response.end()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  let driver: RuntimeDriver | undefined
  let ref: Awaited<ReturnType<RuntimeDriver['createSession']>> | undefined
  try {
    if (mode === 'adapter') driver = new PiAdapter({ remoteTools })
    else {
      // Build first: this starts the actual managed JS worker, not a protocol stub.
      const built = await import(new URL('../../harness/dist/drivers/pi-isolated.js', import.meta.url).href)
      driver = new built.PiIsolatedDriver({ remoteTools }) as RuntimeDriver
    }
    const agent: AgentConfig = { id: 'agent', name: 'Fixture', harnessKind: 'pi', llmProvider: 'anthropic', llmModel: 'fixture', capabilities: [], createdBy: 'test', createdAt: '', harnessConfig: { kind: 'pi', subagentsEnabled: false, apiKey: 'fixture-only', baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}` } }
    ref = await driver.createSession({ agentConfig: agent, workspace: cloud, systemSessionId: 'session', runtimeSession: { type: 'pi', id: 'restored-runtime-session' } })
    const turn = driver.submit(ref, { query: 'Read note.txt, write result.txt, then answer.' })
    const events: any[] = []
    const consume = (async () => { for await (const event of turn.events) events.push(event) })()
    const result = await turn.result; await consume
    expect(result.error).toBeUndefined()
    expect(requests).toHaveLength(3)
    expect(JSON.stringify(requests[1].messages)).toContain('DEVICE_CONTEXT_ONLY')
    expect(JSON.stringify(requests)).not.toContain('CLOUD_FILE_MUST_NOT_BE_READ')
    expect(readFileSync(join(device, 'result.txt'), 'utf8')).toBe('DEVICE_WRITE_ONLY')
    expect(existsSync(join(cloud, 'result.txt'))).toBe(false)
    expect(sandboxFile).toHaveBeenCalledTimes(2)
    expect(events.find(event => event.type === 'run.completed')).toMatchObject({ finalText: 'Device task completed.' })
    if (mode === 'worker') {
      requests.splice(0)
      waitForAbort = true
      const stopped = driver.submit(ref, { query: 'Start reading, then wait for cancellation.' })
      const stoppedEvents: any[] = []
      const draining = (async () => { for await (const event of stopped.events) stoppedEvents.push(event) })()
      await vi.waitFor(() => expect(remoteSignal).toBeDefined(), { timeout: 15_000 })
      await stopped.cancel()
      expect(remoteSignal!.aborted).toBe(true)
      await stopped.result; await draining
      expect(stoppedEvents.some(event => event.type === 'run.cancelled')).toBe(true)
      expect(sandboxFile).toHaveBeenCalledTimes(2)
    }
  } finally {
    if (driver && ref) await driver.closeSession?.(ref)
    await daemon.close(); store.close()
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()))
  }
}, 120_000)
