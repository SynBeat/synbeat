import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { acquireRunLease, releaseRunLease } from './runLease.js'

const roots:string[]=[]
async function resource(){const root=await mkdtemp('/private/tmp/ax-run-');roots.push(root);return root}
async function fixture(){const state=await resource();await mkdir(join(state,'state'));return join(state,'state')}
afterEach(async()=>{for(const root of roots.splice(0))await rm(root,{recursive:true,force:true})})
describe.skipIf(process.platform!=='darwin')('private workspace run ownership',()=>{
  it('does not admit a new run while the old supervisor still owns its resources',async()=>{
    const state=await fixture(),first=await resource(),next=await resource()
    const path=await acquireRunLease(state,'agent',first)
    await writeFile(join(first,'launch.json'),'{}')
    await expect(acquireRunLease(state,'agent',next,1)).rejects.toMatchObject({status:409})
    expect(JSON.parse(await readFile(path,'utf8')).root).toBe(first)
    await releaseRunLease(path,first)
  })
  it('does not release another run and admits the next after its owner has cleaned up',async()=>{
    const state=await fixture(),first=await resource(),next=await resource()
    const path=await acquireRunLease(state,'agent',first)
    await releaseRunLease(path,next);expect(await stat(path)).toBeTruthy()
    await rm(first,{recursive:true,force:true})
    expect(await acquireRunLease(state,'agent',next)).toBe(path)
    await releaseRunLease(path,next);await expect(stat(path)).rejects.toMatchObject({code:'ENOENT'})
  })
  it('keeps different Agents independent and rejects damaged ownership metadata',async()=>{
    const state=await fixture(),first=await resource(),next=await resource(),other=await resource()
    const path=await acquireRunLease(state,'agent',first)
    const unrelated=await acquireRunLease(state,'other',other)
    await writeFile(path,'{"root":"/unrelated/user/files"}')
    await expect(acquireRunLease(state,'agent',next,1)).rejects.toMatchObject({status:409})
    expect(JSON.parse(await readFile(unrelated,'utf8')).root).toBe(other)
  })
})
