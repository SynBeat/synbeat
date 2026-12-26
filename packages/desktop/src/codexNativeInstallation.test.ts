import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { execFile, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { NativeAccounts } from './nativeAccounts.js'
import { CodexNativeInstallation } from './codexNativeInstallation.js'
import { CodexSetupClient } from './codexProbe.js'

it('drops the previous system proxy when the shared installation reconnects without one',()=>{
  const installation=new CodexNativeInstallation()
  const previous={...installation.env}
  const original=installation.launchEnvironment
  installation.proxy='http://127.0.0.1:41998'
  expect(installation.env.HTTPS_PROXY).toBe(installation.proxy)
  installation.proxy='http://127.0.0.1:41999'
  expect(installation.env.HTTPS_PROXY).toBe(installation.proxy)
  installation.proxy=undefined
  expect(installation.launchEnvironment).toBe(original)
  expect(installation.env.HTTPS_PROXY===previous.HTTPS_PROXY).toBe(true)
  expect(installation.env.NO_PROXY===previous.NO_PROXY).toBe(true)
})

const fixture={account:{type:'fixture'} as Record<string,unknown>,readiness:'ready',config:{model:'fixture'} as Record<string,unknown>}
vi.mock('./codexDiscovery.js', () => ({
  // A tiny, stable executable stand-in keeps token tests independent of cold
  // disk reads of node.exe and concurrent Windows process startup.
  currentCodex: async () => ({ kind: 'found', executable: fileURLToPath(import.meta.url) }),
}))
vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(), spawn: vi.fn(),
  execFile: vi.fn((_exe:string,_args:string[],_options:unknown,done:(error:null,result:{stdout:string})=>void) =>
    done(null,{stdout:'codex-cli fixture'})),
}))
vi.mock('./codexProbe.js', () => ({
  CodexSetupClient: class {
    reusable=true
    initialized() {}
    async close() {}
    async request(method: string) {
      if (method === 'windowsSandbox/readiness') return {status:fixture.readiness}
      if (method === 'account/read') return { account: fixture.account }
      if (method === 'config/read') return { config: fixture.config }
      return {}
    }
  },
}))

it('checks the verified binary during initialization but gates all other RPCs on the handshake',async()=>{
  const root=mkdtempSync(join(tmpdir(),'synbeat-handshake-'))
  let release!:()=>void
  const gate=new Promise<void>(resolve=>{release=resolve})
  const request=vi.spyOn(CodexSetupClient.prototype,'request').mockImplementationOnce(()=>gate)
  const initialized=vi.spyOn(CodexSetupClient.prototype,'initialized')
  vi.mocked(execFile).mockClear()
  const installation=new CodexNativeInstallation()
  installation.env.CODEX_HOME=root
  const inspection=installation.inspect(new AbortController().signal)
  try{
    await vi.waitFor(()=>expect(execFile).toHaveBeenCalledOnce(),{timeout:4000})
    expect(request.mock.calls.map(([method])=>method)).toEqual(['initialize'])
    expect(initialized).not.toHaveBeenCalled()
    release()
    await expect(inspection).resolves.toMatchObject({runtimeVersion:'fixture',nativeModelId:'fixture'})
    expect(initialized).toHaveBeenCalledOnce()
    expect(request.mock.calls.map(([method])=>method)).toContain('account/read')
  }finally{
    release()
    await inspection.catch(()=>undefined)
    request.mockRestore()
    initialized.mockRestore()
    rmSync(root,{recursive:true,force:true})
  }
})

it.runIf(process.platform==='win32')('rechecks a missing Windows sandbox immediately after a user finishes setup',async()=>{
  const root=mkdtempSync(join(tmpdir(),'synbeat-sandbox-check-'))
  try {
    const installation=new CodexNativeInstallation()
    installation.env.CODEX_HOME=root
    const signal=new AbortController().signal
    for(const readiness of ['notConfigured','updateRequired','ready']){
      fixture.readiness=readiness
      const inspected=await installation.inspect(signal)
      expect(inspected.needsWindowsSetup).toBe(readiness!=='ready')
      expect(inspected.unattendedSandbox).toBe(readiness==='notConfigured'?'full':'workspace')
      const calls=vi.mocked(spawn).mock.calls.length
      await installation.inspect(signal,true)
      expect(vi.mocked(spawn)).toHaveBeenCalledTimes(calls)
    }
  } finally {fixture.readiness='ready';rmSync(root,{recursive:true,force:true})}
})
it.runIf(process.platform==='win32').each(['elevated','unelevated','unknown'])('never drops an existing Windows sandbox setting (%s)',async sandbox=>{
  const root=mkdtempSync(join(tmpdir(),'synbeat-sandbox-explicit-'))
  try{
    fixture.config.windows={sandbox};fixture.readiness='notConfigured'
    const installation=new CodexNativeInstallation()
    installation.env.CODEX_HOME=root
    expect((await installation.inspect(new AbortController().signal)).unattendedSandbox).toBe('workspace')
  }finally{delete fixture.config.windows;fixture.readiness='ready';rmSync(root,{recursive:true,force:true})}
})
it('can hand the verified setup transport to history without the inspection deadline or a second process', async()=>{
  const root=mkdtempSync(join(tmpdir(),'synbeat-history-check-'))
  const keep=vi.fn(),installation=new CodexNativeInstallation(undefined,keep)
  installation.env.CODEX_HOME=root
  const first=new AbortController()
  vi.mocked(spawn).mockClear()
  try{
    const verified=await installation.inspect(first.signal)
    first.abort()
    expect(keep).toHaveBeenCalledTimes(1)
    expect(keep.mock.calls[0][0]).toBe(verified)
    expect(keep.mock.calls[0][1].signal.aborted).toBe(false)
    expect(await installation.inspect(new AbortController().signal)).toBe(verified)
    expect(spawn).toHaveBeenCalledTimes(1)
  }finally{rmSync(root,{recursive:true,force:true})}
})

it('revalidates changed credentials without invalidating a verified user in the same workspace',async()=>{
  const root=mkdtempSync(join(tmpdir(),'synbeat-token-')), db=new DatabaseSync(':memory:')
  const installation=new CodexNativeInstallation(new NativeAccounts(db).generation)
  installation.env.CODEX_HOME=root
  const signal=new AbortController().signal
  const rotate=(account_id:string,access_token:string)=>writeFileSync(join(root,'auth.json'),JSON.stringify({auth_mode:'chatgpt',tokens:{account_id,access_token}}))
  try{
    fixture.account={type:'chatgpt',email:'dev@example.test',planType:'pro'}
    rotate('org','token1')
    const first=await installation.inspect(signal)
    rotate('org','token2')
    fixture.account.planType='team'
    const refreshed=await installation.inspect(signal,true)
    expect(refreshed.credentialGeneration).toBe(first.credentialGeneration)
    expect(refreshed.fingerprint).not.toBe(first.fingerprint)
    rotate('different','token3')
    await expect(installation.inspect(signal,true)).rejects.toThrow('account changed')
    expect((await installation.inspect(signal)).credentialGeneration).not.toBe(first.credentialGeneration)
  }finally{fixture.account={type:'fixture'};db.close();rmSync(root,{recursive:true,force:true})}
},20_000)

it('checks files during a running turn without starting another app-server, and probes again on the next preparation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'synbeat-probe-'))
  vi.mocked(spawn).mockClear()
  const installation = new CodexNativeInstallation()
  installation.env.CODEX_HOME = root
  const signal = new AbortController().signal
  const clock = vi.spyOn(Date, 'now')
  try {
    writeFileSync(join(root, 'auth.json'), '{}')
    const baseline = await installation.inspect(signal)
    clock.mockReturnValue(Date.now() + 20_000)
    expect(await installation.inspect(signal, true)).toBe(baseline)
    expect(spawn).toHaveBeenCalledTimes(1)
    expect(await installation.inspect(signal)).toBe(baseline)
    expect(spawn).toHaveBeenCalledTimes(1)
    clock.mockReturnValue(Date.now()+30_000)
    await installation.inspect(signal)
    expect(spawn).toHaveBeenCalledTimes(1)
    // Every input of a preparation is hashed on each check. Re-reading the account and
    // configuration through a new process is only needed long after the last one.
    clock.mockReturnValue(Date.now()+10*60_000+1_000)
    await installation.inspect(signal)
    expect(spawn).toHaveBeenCalledTimes(2)
    writeFileSync(join(root, 'auth.json'), '{"changed":true}')
    await expect(installation.inspect(signal, true)).rejects.toThrow('changed')
  } finally {
    clock.mockRestore()
    rmSync(root, { recursive: true, force: true })
  }
}, 20_000)

const binaryReads = vi.hoisted(() => ({ streams: 0 }))
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return { ...actual, createReadStream: (...args: Parameters<typeof actual.createReadStream>) => { binaryReads.streams++; return actual.createReadStream(...args) } }
})

it('serves a running turn the configuration it was launched with when files change, and re-probes for the next turn', async () => {
  const root = mkdtempSync(join(tmpdir(), 'synbeat-launch-pin-'))
  vi.mocked(spawn).mockClear()
  const installation = new CodexNativeInstallation()
  installation.env.CODEX_HOME = root
  const signal = new AbortController().signal
  try {
    writeFileSync(join(root, 'auth.json'), '{}')
    writeFileSync(join(root, 'config.toml'), 'model="fixture"\n')
    fixture.config = { model: 'fixture' }
    const launch = await installation.inspect(signal)
    expect(launch.stale).toBeUndefined()
    // The user edits Codex's configuration, or Codex updates its binary, mid-turn.
    writeFileSync(join(root, 'config.toml'), 'model="fixture"\nsandbox_mode="read-only"\n')
    fixture.config = { model: 'fixture', sandbox_mode: 'read-only' }
    const during = await installation.inspect(signal, true)
    expect(during).toMatchObject({ stale: true, runtimeVersion: launch.runtimeVersion, binaryDigest: launch.binaryDigest,
      nativeModelId: launch.nativeModelId, credentialGeneration: launch.credentialGeneration })
    expect(during.configurationDigest).toBe(launch.configurationDigest)
    expect(spawn).toHaveBeenCalledTimes(1)
    // The next turn is prepared from what is on disk now.
    const next = await installation.inspect(signal)
    expect(next.stale).toBeUndefined()
    expect(next.configurationDigest).not.toBe(launch.configurationDigest)
    expect(spawn).toHaveBeenCalledTimes(2)
    expect(await installation.inspect(signal, true)).toBe(next)
  } finally { fixture.config = { model: 'fixture' }; rmSync(root, { recursive: true, force: true }) }
}, 20_000)

let elapsed = 0
it('hashes an unchanged binary once and keeps re-reading it off the path that checks a running turn', async () => {
  const root = mkdtempSync(join(tmpdir(), 'synbeat-binary-'))
  const installation = new CodexNativeInstallation()
  installation.env.CODEX_HOME = root
  const signal = new AbortController().signal
  const start = performance.now()
  const clock = vi.spyOn(Date, 'now'), timing = vi.spyOn(performance, 'now').mockImplementation(() => start + elapsed)
  try {
    writeFileSync(join(root, 'auth.json'), '{}')
    const before = binaryReads.streams
    const launch = await installation.inspect(signal)
    expect(binaryReads.streams).toBe(before + 1)
    for (const minutes of [1, 4, 6, 30, 120]) {
      elapsed = minutes * 60_000; clock.mockReturnValue(Date.now() + elapsed)
      // Resolves at once: a slow disk can never turn a routine check into a stopped turn.
      expect(await installation.inspect(signal, true)).toMatchObject({ binaryDigest: launch.binaryDigest })
    }
    expect(binaryReads.streams).toBe(before + 1)
  } finally { elapsed = 0; clock.mockRestore(); timing.mockRestore(); rmSync(root, { recursive: true, force: true }) }
}, 20_000)
