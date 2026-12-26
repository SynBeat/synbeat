import { afterEach, describe, expect, it, vi } from 'vitest'
import { PassThrough } from 'node:stream'
import { StdioCodexClient, type CodexHandlers, type CodexRecord } from './codex-client.js'

const clients: StdioCodexClient[] = []
afterEach(async () => { for (const client of clients.splice(0)) await client.close() })
function fixture(overrides: Partial<CodexHandlers> = {}, timeout = 500, frame = 2048) {
  const stdin = new PassThrough(), stdout = new PassThrough()
  const sent: CodexRecord[] = []
  let buffer = ''
  stdin.on('data', (chunk: Buffer) => {
    buffer += chunk.toString()
    let newline: number
    while ((newline = buffer.indexOf('\n')) >= 0) {
      sent.push(JSON.parse(buffer.slice(0, newline))); buffer = buffer.slice(newline + 1)
    }
  })
  let exit!: () => void
  const exited = new Promise<void>(resolve => { exit = resolve })
  const handlers: CodexHandlers = { notification: vi.fn(), request: vi.fn(async () => ({ decision: 'decline' })), failure: vi.fn(), ...overrides }
  const stop = vi.fn(async () => { stdout.end(); stdin.end(); exit() })
  const client = new StdioCodexClient({ stdin, stdout, exited, stop }, handlers, timeout, frame)
  clients.push(client)
  const send = (value: unknown) => stdout.write(JSON.stringify(value) + '\n')
  return { client, stdin, stdout, sent, handlers, send, stop, exit }
}

describe('Codex JSONL transport', () => {
  it('handles fragmented UTF-8 frames and correlates responses out of order', async () => {
    const f = fixture()
    const one = f.client.request('one', {}), two = f.client.request('two', {})
    f.send({ id: f.sent[1].id, result: { second: true } })
    const bytes = Buffer.from(JSON.stringify({ id: f.sent[0].id, result: { text: '你好' } }) + '\n')
    for (const byte of bytes) f.stdout.write(Buffer.from([byte]))
    expect(await one).toEqual({ text: '你好' })
    expect(await two).toEqual({ second: true })
    f.send({ id: f.sent[0].id, result: { duplicate: true } })
    expect(f.handlers.failure).not.toHaveBeenCalled()
  })
  it('keeps native requests independent of client IDs and returns a bounded error for unknown interactions', async () => {
    const f = fixture({ request: vi.fn(async method => { if (method === 'unknown') throw new Error('credential diagnostic'); return { decision: 'accept' } }) })
    const own = f.client.request('initialize', {})
    f.send({ method: 'approval', id: f.sent[0].id, params: {} })
    f.send({ method: 'unknown', id: 'server-2', params: {} })
    await vi.waitFor(() => expect(f.sent).toHaveLength(3))
    expect(f.sent).toContainEqual({ id: 1, result: { decision: 'accept' } })
    expect(f.sent).toContainEqual({ id: 'server-2', error: { code: -32601, message: 'Request unavailable in this integration' } })
    f.send({ id: 1, result: { userAgent: 'fixture' } })
    expect(await own).toEqual({ userAgent: 'fixture' })
    expect(JSON.stringify(f.sent)).not.toContain('credential diagnostic')
  })
  it('cancels a resolved server request and suppresses a late approval response', async () => {
    let finish!: (value: unknown) => void, signal!: AbortSignal
    const f = fixture({ request: vi.fn(async (_method, _params, value) => { signal = value; return new Promise(resolve => { finish = resolve }) }) })
    f.send({ id: 'approval', method: 'item/fileChange/requestApproval', params: {} })
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
    f.send({ method: 'serverRequest/resolved', params: { threadId: 'thread', requestId: 'approval' } })
    expect(signal.aborted).toBe(true)
    finish({ decision: 'accept' })
    await new Promise(resolve => setImmediate(resolve))
    expect(f.sent).toEqual([])
  })
  it.each(['invalid JSON\n', '{"id":1,"result":{},"error":{}}\n', '{"method":"event","params":[]}\n'])('fails closed for malformed data: %s', async line => {
    const f = fixture(), pending = f.client.request('initialize', {})
    const rejected = expect(pending).rejects.toThrow('protocol')
    f.stdout.write(line); await rejected
    expect(f.handlers.failure).toHaveBeenCalledOnce()
  })
  it('limits an unterminated frame and refuses duplicate outstanding server request IDs', async () => {
    const large = fixture(), pending = large.client.request('initialize', {})
    const rejected = expect(pending).rejects.toThrow('limit')
    large.stdout.write('x'.repeat(2049)); await rejected
    const duplicate = fixture({ request: async () => new Promise(() => undefined) })
    duplicate.send({ id: 'same', method: 'approval', params: {} })
    duplicate.send({ id: 'same', method: 'approval', params: {} })
    expect(duplicate.handlers.failure).toHaveBeenCalledOnce()
  })
  it.each(['thread/resume','thread/fork','initialize'])('sanitizes writer conflicts on %s',async method=>{
    const f=fixture(),pending=f.client.request(method,{})
    const rejected=expect(pending).rejects.toMatchObject({writerBusy:method!=='initialize',message:'Codex rejected '+method+' (-32600).'})
    f.send({id:1,error:{code:-32600,message:'thread private-id already has an active writer in private-path'}})
    await rejected
  })
  it('does not expose native error text or diagnostics to the caller', async () => {
    const f = fixture(), pending = f.client.request('thread/resume', {})
    const rejected = expect(pending).rejects.toMatchObject({ code: -32600, message: 'Codex rejected thread/resume (-32600).' })
    f.send({ id: 1, error: { code: -32600, message: 'secret-token local path', data: { credentials: 'private' } } })
    await rejected
  })
  it('settles all pending calls on timeout or process exit and makes cleanup idempotent', async () => {
    const timeout = fixture({}, 15), first = timeout.client.request('one', {}), second = timeout.client.request('two', {})
    const settled = await Promise.allSettled([first, second])
    expect(settled.every(value => value.status === 'rejected')).toBe(true)
    expect(timeout.handlers.failure).toHaveBeenCalledOnce()
    const exited = fixture(), pending = exited.client.request('initialize', {})
    const rejected = expect(pending).rejects.toThrow('exited')
    exited.exit(); await rejected
    await Promise.all([exited.client.close(), exited.client.close()])
    expect(exited.stop).toHaveBeenCalledOnce()
  })
})
