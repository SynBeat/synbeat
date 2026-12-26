import {afterEach,expect,it,vi} from 'vitest'
import {fileURLToPath} from 'node:url'
import {execFile} from 'node:child_process'
import {ClaudeInstallation,probeClaude,claudeStreamArgs} from './claudeNative.js'
import {DatabaseSync} from 'node:sqlite'
import {NativeAccounts} from './nativeAccounts.js'
import {nativeExecutable,trusted} from './codexDiscovery.js'

vi.mock('node:child_process',async original=>({...await original<typeof import('node:child_process')>(),execFile:vi.fn()}))
vi.mock('./codexDiscovery.js',()=>({
  nativeExecutable:vi.fn(async()=>'/fixture/claude'),
  trusted:vi.fn(),
}))
afterEach(()=>vi.resetAllMocks())

it('only enables native commands on an explicitly unattended project-scoped Claude launch',()=>{
  const linked={promptFile:'prompt',forkFrom:'old'}
  const standard=claudeStreamArgs('new',false,linked)
  expect(standard).toContain('--permission-prompt-tool')
  expect(standard[standard.indexOf('--tools')+1]).toBe('')
  expect(standard).not.toContain('bypassPermissions')
  expect(()=>claudeStreamArgs('new',false,undefined,true)).toThrow('project-scoped')
  const unattended=claudeStreamArgs('new',false,linked,true)
  expect(unattended).toEqual(expect.arrayContaining(['--permission-mode','bypassPermissions','--strict-mcp-config','--fork-session','old']))
  expect(unattended).not.toContain('--tools')
  expect(unattended).not.toContain('--permission-prompt-tool')
})

it.each(['2.1.267','2.1.355','2.2.0','3.0.0'])('refreshes the project prompt on both permission transitions with Claude %s',runtimeVersion=>{
  for(const unattended of [true,false]){
    for(const forkFrom of [undefined,'source']){
      const args=claudeStreamArgs('chat',true,{promptFile:'policy',runtimeVersion,forkFrom},unattended)
      expect(args.slice(args.indexOf('--system-prompt-snapshot'),args.indexOf('--system-prompt-snapshot')+2)).toEqual(['--system-prompt-snapshot','off'])
      expect(args[args.indexOf('--resume')+1]).toBe(forkFrom??'chat')
      expect(args.includes('bypassPermissions')).toBe(unattended)
      expect(args.includes('--tools')).toBe(!unattended)
    }
  }
})
it('keeps CLI versions without prompt snapshots compatible',()=>{
  for(const runtimeVersion of ['2.1.221','2.1.266','2.0.999',undefined])
    expect(claudeStreamArgs('chat',true,{promptFile:'policy',runtimeVersion})).not.toContain('--system-prompt-snapshot')
})

it.skipIf(!['win32','darwin'].includes(process.platform))('reports signature timeout separately from an invalid Claude publisher',async()=>{
  vi.mocked(trusted).mockRejectedValueOnce(new DOMException('Timeout','TimeoutError')).mockResolvedValue(false)
  const signal=new AbortController().signal
  expect(await probeClaude(signal)).toMatchObject({installation:'unverified',issue:'timeout',protocol:'not_checked'})
  const rejected=await probeClaude(signal)
  expect(rejected.installation).toBe('unverified')
  expect(rejected.issue).toBeUndefined()
  expect(trusted).toHaveBeenCalledTimes(2)
})

it('shares concurrent checks, retries one empty status and skips OS discovery on active rechecks',async()=>{
  vi.mocked(nativeExecutable).mockResolvedValue(fileURLToPath(import.meta.url))
  vi.mocked(trusted).mockResolvedValue(true)
  let checks=0
  vi.mocked(execFile).mockImplementation(((exe:string,args:string[],options:unknown,done:Function)=>{
    const stdout=args[0]==='--version'?'2.1.150 (Claude Code)':++checks===1?'':JSON.stringify({loggedIn:true})
    setTimeout(()=>done(null,{stdout}),20)
  }) as unknown as typeof execFile)
  const cli=new ClaudeInstallation(),signal=new AbortController().signal
  const [a,b]=await Promise.all([cli.inspect(signal),cli.inspect(signal)])
  expect(a).toBe(b)
  expect(checks).toBe(2)
  const resolutions=vi.mocked(trusted).mock.calls.length
  const clock=vi.spyOn(performance,'now').mockReturnValue(performance.now()+31000)
  try{
    expect((await cli.inspect(signal,true)).credentialGeneration).toBe(a.credentialGeneration)
    expect(checks).toBe(3)
    expect(trusted).toHaveBeenCalledTimes(resolutions)
  }finally{clock.mockRestore()}
})

it.each([false,true])('reports a failed Claude check without returning CLI output, signed out %s',async signedOut=>{
  vi.mocked(nativeExecutable).mockResolvedValue(fileURLToPath(import.meta.url))
  vi.mocked(trusted).mockResolvedValue(true)
  let checks=0
  vi.mocked(execFile).mockImplementation(((exe:string,args:string[],options:unknown,done:Function)=>{
    if(args[0]==='--version')return done(null,{stdout:'2.1.150 (Claude Code)'})
    checks++
    done(null,{stdout:signedOut?'{"loggedIn":false}':'private CLI output'})
  }) as unknown as typeof execFile)
  const result=new ClaudeInstallation().inspect(new AbortController().signal)
  await expect(result).rejects.toMatchObject({reason:signedOut?'signed-out':'login-check'})
  expect(checks).toBe(signedOut?1:2)
})

it('keeps an OAuth project generation across CLI display changes but still probes on each new request',async()=>{
  vi.mocked(nativeExecutable).mockResolvedValue(fileURLToPath(import.meta.url))
  vi.mocked(trusted).mockResolvedValue(true)
  const status={loggedIn:true,authMethod:'oauth_token',apiProvider:'firstParty',configDirectory:'config',
    projectsDirectory:'projects',loginExpiresAt:null}
  let raw=JSON.stringify(status),checks=0
  vi.mocked(execFile).mockImplementation(((_exe:string,args:string[],_options:unknown,done:Function)=>{
    if(args[0]==='--version')return done(null,{stdout:'2.1.355 (Claude Code)'})
    checks++
    done(null,{stdout:raw})
  }) as unknown as typeof execFile)
  const db=new DatabaseSync(':memory:')
  try{
    const installation=()=>new ClaudeInstallation(new NativeAccounts(db).generation)
    const cli=installation(),signal=new AbortController().signal
    const first=await cli.inspect(signal)
    expect(first.identified).toBe(false)
    raw=JSON.stringify({...status,analyticsDisabled:true,consoleProfileSignInOffered:false},null,2)
    expect((await cli.inspect(signal)).credentialGeneration).toBe(first.credentialGeneration)
    expect((await installation().inspect(signal)).credentialGeneration).toBe(first.credentialGeneration)
    raw=JSON.stringify({...status,accountId:'changed'})
    expect((await cli.inspect(signal)).credentialGeneration).not.toBe(first.credentialGeneration)
    expect(checks).toBe(4)
  }finally{db.close()}
})

it('rechecks Claude login on a new request, reusing binary data only',async()=>{
  const file=fileURLToPath(import.meta.url)
  vi.mocked(nativeExecutable).mockResolvedValue(file)
  vi.mocked(trusted).mockResolvedValue(true)
  let account='alpha',checks=0,versions=0
  vi.mocked(execFile).mockImplementation(((exe:string,args:string[],options:unknown,done:Function)=>{
    if(args[0]==='--version'){versions++;done(null,{stdout:'2.1.150 (Claude Code)'})}
    else {checks++;done(null,{stdout:JSON.stringify({loggedIn:true,authMethod:'claude.ai',orgId:'test',email:account+'@example.test'})})}
  }) as unknown as typeof execFile)
  const cli=new ClaudeInstallation(),signal=new AbortController().signal
  const first=await cli.inspect(signal)
  account='beta'
  const second=await cli.inspect(signal)
  expect(second.credentialGeneration).not.toBe(first.credentialGeneration)
  expect(second.binaryDigest).toBe(first.binaryDigest)
  expect(await cli.inspect(signal,true)).toBe(second)
  expect([checks,versions]).toEqual([2,1])
})
