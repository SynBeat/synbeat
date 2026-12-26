import {afterEach,expect,it,vi} from 'vitest'
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {ClaudeInstallation} from './claudeNative.js'

const fixture=vi.hoisted(()=>({file:'',checks:0,loggedIn:true,user:'one'}))
vi.mock('./codexDiscovery.js',()=>({
  nativeExecutable:async()=>fixture.file,
  trusted:async()=>true,
}))
vi.mock('node:child_process',async original=>({
  ...await original<typeof import('node:child_process')>(),
  execFile:(_file:string,args:string[],_options:unknown,done:(error:null,result:{stdout:string})=>void)=>{
    if(args.includes('--version'))return done(null,{stdout:'2.1.0 (Claude Code)'})
    fixture.checks++
    done(null,{stdout:JSON.stringify({loggedIn:fixture.loggedIn,authMethod:'claude.ai',orgId:'org',accountId:fixture.user})})
  },
}))

let root:string|undefined
afterEach(()=>{
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  if(root)rmSync(root,{recursive:true,force:true})
})
function setup(){
  root=mkdtempSync(join(tmpdir(),'synbeat-login-test-'))
  vi.stubEnv('CLAUDE_CONFIG_DIR',root)
  vi.stubEnv('USERPROFILE',root)
  vi.stubEnv('HOME',root)
  fixture.file=join(root,'fixture')
  fixture.user='one'
  fixture.checks=0
  fixture.loggedIn=true
  writeFileSync(fixture.file,'fake CLI')
  return {install:new ClaudeInstallation(),signal:new AbortController().signal,credentials:join(root,'.credentials.json')}
}
it('shares the signed turn inspection but rechecks new turns with no file-backed credentials',async()=>{
  const {install,signal}=setup()
  await install.inspect(signal)
  await install.inspect(signal,true)
  expect(fixture.checks).toBe(1)
  await install.inspect(signal)
  expect(fixture.checks).toBe(2)
})
it.runIf(process.platform==='win32')('shares identical Windows logins only until the credentials, settings or executable change',async()=>{
  const {install,signal,credentials}=setup()
  writeFileSync(credentials,'fixture')
  const first=await install.inspect(signal)
  await install.inspect(signal)
  await install.inspect(signal,true)
  expect(fixture.checks).toBe(1)
  writeFileSync(credentials,'fixture changed')
  fixture.user='two'
  const second=await install.inspect(signal)
  expect(second.credentialGeneration).not.toBe(first.credentialGeneration)
  expect(fixture.checks).toBe(2)
  writeFileSync(join(root!,'settings.json'),'{}')
  await install.inspect(signal)
  expect(fixture.checks).toBe(3)
  install.proxy='http://localhost:9876'
  await install.inspect(signal)
  expect(fixture.checks).toBe(4)
  writeFileSync(fixture.file,'replacement CLI')
  await expect(install.inspect(signal,true)).rejects.toMatchObject({reason:'changed'})
  expect((await install.inspect(signal)).binaryDigest).not.toBe(first.binaryDigest)
  rmSync(credentials)
  fixture.loggedIn=false
  await expect(install.inspect(signal)).rejects.toMatchObject({reason:'signed-out'})
  expect(fixture.checks).toBe(6)
})
