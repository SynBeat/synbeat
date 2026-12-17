import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
const exec=promisify(execFile)
export interface NativeEnginePaths {opencodeBin?:string;hermesPython?:string}
/** Only project/bundle-owned, version-pinned engines are advertised to Hub. */
export async function nativeEngines(root:string):Promise<{paths:NativeEnginePaths;harnesses:string[];roots:string[]}>{
  if(process.platform==='win32')return {paths:{},harnesses:['pi'],roots:[]}
  const paths:NativeEnginePaths={},harnesses=['pi','dsh'],roots:string[]=[]
  const opencode=join(root,'opencode','opencode'),python=join(root,'python',`cpython-3.12.13-macos-${process.arch==='arm64'?'aarch64':'x86_64'}-none`,'bin','python3.12')
  if(existsSync(opencode)){const result=await exec(opencode,['--version'],{timeout:5000});if(result.stdout.trim()!=='1.19.5')throw new Error('OpenCode runtime version mismatch');paths.opencodeBin=opencode;harnesses.push('opencode')}
  if(existsSync(python)){const result=await exec(python,['-I','-B','-c','import importlib.metadata; print(importlib.metadata.version("hermes-agent"))'],{timeout:5000});if(result.stdout.trim()!=='0.19.0')throw new Error('Hermes runtime version mismatch');paths.hermesPython=python;harnesses.push('hermes')}
  if(paths.opencodeBin||paths.hermesPython)roots.push(root)
  return {paths,harnesses,roots}
}
