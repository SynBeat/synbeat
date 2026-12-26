import {describe,expect,it,vi} from 'vitest'
import {NativeFolderLists,NativeProjectLists} from './nativeProjectLists'

const list={enabled:true,projects:[{id:'opaque',name:'Example',updatedAt:1}]}
describe('execution folder picker reads',()=>{
  it('shares one request across restore and open, including a refresh over an existing snapshot',async()=>{
    let time=0
    const cache=new NativeFolderLists(()=>time)
    const read=vi.fn(async()=>({nodeId:'pc',items:[],history:[]}))
    const restore=cache.load('chat',read)
    expect(cache.load('chat',read)).toBe(restore)
    await restore
    expect(cache.peek('chat')?.fresh).toBe(true)
    expect(read).toHaveBeenCalledTimes(1)
    const refresh=cache.load('chat',read)
    expect(cache.peek('chat')?.fresh).toBe(false)
    expect(cache.load('chat',read)).toBe(refresh)
    await refresh
    expect(read).toHaveBeenCalledTimes(2)
    time=5000
    expect(cache.peek('chat')?.fresh).toBe(false)
    expect(cache.peek('other')).toBeUndefined()
    await expect(cache.load('chat',async()=>{throw Error('revoked')})).rejects.toThrow()
    expect(cache.peek('chat')).toBeUndefined()
  })
})
describe('recent native projects',()=>{
  it('joins a pending lookup across picker mounts and expires the result',async()=>{
    let now=0
    const cache=new NativeProjectLists(()=>now)
    const read=vi.fn(async()=>list)
    const opening=cache.load('one',read)
    expect(cache.load('one',read)).toBe(opening)
    await opening
    expect(read).toHaveBeenCalledTimes(1)
    now=29_999
    expect(cache.peek('one')).toEqual({list,fresh:true})
    now=30_000
    expect(cache.peek('one')).toEqual({list,fresh:false})
    now=180_000
    expect(cache.peek('one')).toBeUndefined()
  })
  it('isolates accounts, agents, connections and revisions and forgets on failure',async()=>{
    const cache=new NativeProjectLists()
    const owner=['account','agent','connection','revision','tool']
    const scope=JSON.stringify(owner)
    await cache.load(scope,async()=>list)
    for(const key of owner)expect(cache.peek(JSON.stringify(owner.map(item=>item===key?'other':item)))).toBeUndefined()
    await expect(cache.load(scope,async()=>{throw Error('permission changed')})).rejects.toThrow()
    expect(cache.peek(scope)).toBeUndefined()
    await cache.load(scope,async()=>list)
    await cache.load(scope,async()=>({enabled:false,projects:[]}))
    expect(cache.peek(scope)).toBeUndefined()
  })
  it('does not let a stale request replace the new result after logout or device change',async()=>{
    const cache=new NativeProjectLists()
    let release!:()=>void
    const wait=new Promise<void>(resolve=>{release=resolve})
    const old=cache.load('same',async()=>{await wait;return list})
    await Promise.resolve()
    cache.clear()
    const updated={enabled:true,projects:[]}
    await cache.load('same',async()=>updated)
    release()
    await expect(old).rejects.toMatchObject({name:'AbortError'})
    expect(cache.peek('same')?.list).toEqual(updated)
  })
  it('bounds entries and refreshes empty results sooner',async()=>{
    let now=0
    const cache=new NativeProjectLists(()=>now)
    for(let n=0;n<9;n++)await cache.load(String(n),async()=>({enabled:true,projects:[]}))
    expect(cache.peek('0')).toBeUndefined()
    expect(cache.peek('8')?.fresh).toBe(true)
    now=5000
    expect(cache.peek('8')?.fresh).toBe(false)
  })
})
