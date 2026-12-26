import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { logNodeDiagnostic, openDiagnosticLog, silentDiagnosticLog } from './diagnosticLog.js'

const cleanup: Array<() => void> = []
afterEach(() => { for (const remove of cleanup.splice(0).reverse()) remove() })
function fixture(options: { maxBytes?: number; maxFiles?: number } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'synbeat-diagnostic-log-'))
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }))
  const now = new Date('2026-12-24T09:00:00.000Z')
  const log = openDiagnosticLog({ directory, now: () => now, ...options })
  const read = (name = 'desktop.log') => readFileSync(join(directory, name), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
  return { directory, log, read }
}

describe('device diagnostic log', () => {
  it('records node channel stages and redacts arbitrary executor messages', async () => {
    const f = fixture()
    const codes = ['node-registered', 'node-delivery-start', 'node-channel-open', 'node-channel-poll-timeout', 'node-channel-closed']
    for (const code of codes) logNodeDiagnostic(f.log, code)
    logNodeDiagnostic(f.log, 'node-channel-open: private path')
    await f.log.flush()
    const rows = f.read()
    expect(rows.slice(0, codes.length).map(row => row.code)).toEqual(codes)
    expect(rows[codes.length]).toMatchObject({ event: 'node', message: '[redacted]' })
    expect(JSON.stringify(rows)).not.toContain('private path')
  })
  it('keeps the order of records across concurrent writers', async () => {
    const f = fixture()
    for (let index = 0; index < 200; index++) f.log.write('native.outcome', { runId: 'run-' + index })
    await f.log.flush()
    const rows = f.read()
    expect(rows).toHaveLength(200)
    expect(rows.map((row: { seq: number }) => row.seq)).toEqual(rows.map((_: unknown, index: number) => index + 1))
    expect(rows[199]).toMatchObject({ event: 'native.outcome', runId: 'run-199', ts: '2026-12-24T09:00:00.000Z' })
  })
  it('writes flat records and replaces anything that looks like a credential or conversation text', async () => {
    const f = fixture()
    f.log.write('native.start', { runId: 'run', toolErrors: 2, ok: true, none: null,
      // A caller may hand over an optional field that is absent. It is left out, not written as null.
      missing: undefined,
      accessToken: 'abc', user_prompt: 'hello', outputText: 'secret answer', authorization: 'Bearer x',
      multiline: 'first\r\nsecond\u0000', long: 'x'.repeat(400), event: 'injected' })
    await f.log.flush()
    expect(f.read()).toEqual([expect.objectContaining({ seq: 1, event: 'native.start', runId: 'run', toolErrors: 2, ok: true, none: null,
      accessToken: '[redacted]', user_prompt: '[redacted]', outputText: '[redacted]', authorization: '[redacted]',
      multiline: 'first second', long: 'x'.repeat(160) })])
    expect('missing' in f.read()[0]).toBe(false)
    expect(Object.keys(f.read()[0])).not.toContain('injected')
  })
  it('rotates by size and keeps only the configured number of older files', async () => {
    const f = fixture({ maxBytes: 2048, maxFiles: 2 })
    for (let index = 0; index < 300; index++) f.log.write('relay', { action: 'view', index })
    await f.log.flush()
    expect(readdirSync(f.directory).sort()).toEqual(['desktop.1.log', 'desktop.2.log', 'desktop.log'])
    expect(await f.log.files()).toEqual([join(f.directory, 'desktop.log'), join(f.directory, 'desktop.1.log'), join(f.directory, 'desktop.2.log')])
    for (const name of ['desktop.log', 'desktop.1.log', 'desktop.2.log']) expect(f.read(name).length).toBeGreaterThan(0)
    expect(f.read('desktop.log').at(-1).index).toBe(299)
    expect(f.read('desktop.log').at(-1).seq).toBe(300)
  })
  it('appends to the file an earlier run left behind', async () => {
    const f = fixture()
    await f.log.flush()
    writeFileSync(join(f.directory, 'desktop.log'), JSON.stringify({ seq: 7, event: 'earlier' }) + '\n')
    const reopened = openDiagnosticLog({ directory: f.directory, now: () => new Date('2026-12-24T10:00:00.000Z') })
    reopened.write('app.start', { version: '0.1.4' })
    await reopened.flush()
    expect(f.read().map((row: { event: string }) => row.event)).toEqual(['earlier', 'app.start'])
  })
  it('turns itself off, without throwing, when its folder cannot be used', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'synbeat-diagnostic-log-'))
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }))
    const blocked = join(directory, 'file-instead-of-a-folder')
    writeFileSync(blocked, 'not a folder')
    const log = openDiagnosticLog({ directory: blocked })
    expect(() => log.write('app.start', { version: 'x' })).not.toThrow()
    await expect(log.flush()).resolves.toBeUndefined()
    expect(await log.files()).toEqual([])
    rmSync(directory, { recursive: true, force: true })
    log.write('after.removal')
    await expect(log.flush()).resolves.toBeUndefined()
    expect(await log.files()).toEqual([])
  })
  it('keeps the log off once the disk has failed during a write', async () => {
    const f = fixture()
    await f.log.flush()
    rmSync(f.directory, { recursive: true, force: true })
    f.log.write('first')
    await f.log.flush()
    expect(await f.log.files()).toEqual([])
    expect(() => f.log.write('second')).not.toThrow()
    await expect(f.log.flush()).resolves.toBeUndefined()
  })
  it('stays harmless while silent', async () => {
    expect(() => silentDiagnosticLog.write('any')).not.toThrow()
    await expect(silentDiagnosticLog.flush()).resolves.toBeUndefined()
    expect(await silentDiagnosticLog.files()).toEqual([])
  })
})
