import { cp, mkdir, mkdtemp, readFile, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, expect, it } from 'vitest'
import { ensurePrivateDirectory, LocalWorkspaceAuthority } from '@synbeat/local-workspace'
import { WindowsExecution } from '@synbeat/local-runtime'
import { PrivateFiles } from './privateFiles.js'

const roots: string[] = []
afterEach(async()=>{for(const root of roots.splice(0))await rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:100})})

it('checks directory identity and retains file writes after repeated workspace validation',async()=>{
  const root=await mkdtemp(join(tmpdir(),'ax-files-'));roots.push(root)
  const files=new PrivateFiles(join(root,'files')),area=files.executionRoot('fixture')
  files.write('fixture','note.md',Buffer.from('owner output'))
  expect(files.executionRoot('fixture')).toBe(area)
  expect(files.read('fixture','note.md').toString()).toBe('owner output')
  await rename(area,area+'-original');await mkdir(area)
  expect(()=>files.executionRoot('fixture')).toThrow('已被替换')
})

it.skipIf(process.platform!=='win32')('retains ordinary user access across repeated workspace validation',async()=>{
  const root=await mkdtemp(join(tmpdir(),'ax-files-grant-'));roots.push(root)
  ensurePrivateDirectory(root)
  const files=new PrivateFiles(join(root,'files')),workspace=files.executionRoot('fixture')
  const runtime=join(root,'runtime');await mkdir(runtime);const executable=join(runtime,'node.exe');await cp(process.execPath,executable)
  const state=join(root,'state');await mkdir(state)
  const owner={deviceId:'fixture',organizationId:'org',userId:'owner',workspaceId:'fixture'}
  const authority=new LocalWorkspaceAuthority({managedRoot:state,protectedRoots:[]})
  const binding=await authority.bind(owner,{mode:'existing',path:workspace})
  const sandbox=new WindowsExecution({authorizeWindowsExecution:()=>{},authority,stateRoot:state,runtimeReadRoots:[runtime],protectedRoots:[]})
  const child=await sandbox.launch({bindingId:binding.id,owner,executable,args:['-e',"process.stdin.once('data',()=>{require('fs').writeFileSync('child.md','native output');process.exit(0)})"],access:'write',timeoutMs:15000})
  let error='';child.stdout.resume();child.stderr.on('data',b=>error+=b)
  try {
    for(let i=0;i<3;i++)expect(files.executionRoot('fixture')).toBe(workspace)
    child.stdin.write('write\n')
    expect((await child.wait).exitCode,error).toBe(0)
    expect(await readFile(join(workspace,'child.md'),'utf8')).toBe('native output')
  }finally{await child.stop();if(child.resourceRoot)await rm(child.resourceRoot,{recursive:true,force:true})}
},30000)
