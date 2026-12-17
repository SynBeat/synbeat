/** Trusted OpenCode launcher. SRT retains its offline policy; only this run's
 * authenticated internal ACP listener gets an exact loopback port exception. */
import { SandboxManager } from '@anthropic-ai/sandbox-runtime'
import { readFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { createRequire } from 'node:module'

const root=process.argv[2]
const input=JSON.parse(await readFile(join(root,'launch.json'),'utf8'))
const port=input.internalPort
if(!Number.isInteger(port)||port<1024||port>65535)throw new Error('Invalid private listener port')
await SandboxManager.initialize(JSON.parse(await readFile(join(root,'policy.json'),'utf8')))
try{
  const wrapped=await SandboxManager.wrapWithSandboxArgv(input.command)
  const require=createRequire(import.meta.url)
  const parse=require('shell-quote').parse
  const argv=wrapped.argv.length===3&&wrapped.argv[1]==='-c'?parse(wrapped.argv[2]):wrapped.argv
  if(argv.some((value:unknown)=>typeof value!=='string'))throw new Error('Unexpected sandbox shell syntax')
  const index=argv.indexOf('-p')
  if(index<1||argv[index-1]!=='/usr/bin/sandbox-exec')throw new Error('Unexpected Seatbelt launcher')
  argv[index+1]+=`\n(allow network-bind (local ip "localhost:${port}"))\n(allow network-inbound (local ip "localhost:${port}"))\n(allow network-outbound (remote ip "localhost:${port}"))`
  const child=spawn(argv[0],argv.slice(1),{cwd:input.cwd,env:wrapped.env,stdio:'inherit'})
  process.exitCode=await new Promise<number>((resolve,reject)=>{child.once('error',reject);child.once('exit',code=>resolve(code??1))})
}finally{await SandboxManager.reset()}
