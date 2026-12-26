import {describe,expect,it,vi} from 'vitest'
import type {PostgresDatabase} from '@synbeat/core/postgres'
import {onNodeWork,signalNodeWork} from './nodeWorkSignals.js'
import {openPostgresCloudDeviceTools} from './postgresCloudDeviceTools.js'
import {PostgresDeviceFileService} from './postgresDeviceFiles.js'

describe('node work signals',()=>{
  it('tells every listener which node has work, until it stops listening',()=>{
    const first=vi.fn(),second=vi.fn()
    const stopFirst=onNodeWork(first),stopSecond=onNodeWork(second)
    try{
      signalNodeWork('node-a')
      expect(first.mock.calls).toEqual([['node-a']])
      expect(second.mock.calls).toEqual([['node-a']])
      signalNodeWork('node-b')
      expect(first.mock.calls).toEqual([['node-a'],['node-b']])
      expect(second.mock.calls).toEqual([['node-a'],['node-b']])
    }finally{stopFirst();stopSecond()}
    signalNodeWork('node-c')
    expect(first).toHaveBeenCalledTimes(2)
    expect(second).toHaveBeenCalledTimes(2)
  })

  it('keeps telling the other listeners when one of them throws',()=>{
    const healthy=vi.fn()
    const stopBroken=onNodeWork(()=>{throw new Error('listener failed')}),stopHealthy=onNodeWork(healthy)
    try{
      expect(()=>signalNodeWork('node')).not.toThrow()
      expect(healthy).toHaveBeenCalledWith('node')
    }finally{stopBroken();stopHealthy()}
  })
})

// These are the two places where work for a node comes into being. A node that
// is not already serving the Run only learns of the work from its next poll,
// so each has to say so at the moment the work exists.
describe('where new work for a node is announced',()=>{
  it('announces a cloud tool call when it is handed to the computer',async()=>{
    const heard:string[]=[]
    const stop=onNodeWork(id=>heard.push(id))
    try{
      // No tool call exists, so the read below finds nothing. The node is told first.
      const database={withScope:async(_scope:unknown,work:(c:{query:()=>Promise<{rows:unknown[]}>})=>unknown)=>work({query:async()=>({rows:[]})})} as unknown as PostgresDatabase
      const run=openPostgresCloudDeviceTools(database,{organizationId:'org',userId:1},
        {context:{jobId:'job',attempt:1,device:{nodeId:'node',epoch:'epoch'}}} as never)
      await expect(run.execute({id:'call',deadlineAt:Date.now()+5000} as never)).rejects.toThrow()
      expect(heard).toEqual(['node'])
      // A Run whose context names no computer announces nothing.
      const elsewhere=openPostgresCloudDeviceTools(database,{organizationId:'org',userId:1},{context:{jobId:'job',attempt:1}} as never)
      await expect(elsewhere.execute({id:'call',deadlineAt:Date.now()+5000} as never)).rejects.toThrow()
      expect(heard).toEqual(['node'])
    }finally{stop()}
  })

  it('announces a device file request as soon as it is queued, even when the request then fails',async()=>{
    const heard:string[]=[]
    const stop=onNodeWork(id=>heard.push(id))
    try{
      // Only the store is replaced. The request is queued, the node is told, and
      // only then does the request turn out to have lost its grant.
      const service=Object.create(PostgresDeviceFileService.prototype) as PostgresDeviceFileService
      const queued:string[]=[]
      Object.assign(service,{
        blobs:{removeTransfer:async()=>undefined},
        store:{enqueue:async(input:{path:string})=>{queued.push(input.path);return {id:'request'}},
          nodeOf:async()=> 'node',
          inspect:async()=>({accessible:false,state:'cancelled'}),
          cancel:vi.fn().mockResolvedValue(undefined)},
      })
      await expect(service.request('grant','read','notes.txt')).rejects.toMatchObject({statusCode:409})
      expect(queued).toEqual(['notes.txt'])
      expect(heard).toEqual(['node'])
      // A queued request whose node cannot be found announces nothing rather than a guess.
      await expect(service.request('grant','read','other.txt')).rejects.toMatchObject({statusCode:409})
      Object.assign(service,{store:{...service.store,nodeOf:async()=>undefined}})
      await expect(service.request('grant','read','last.txt')).rejects.toMatchObject({statusCode:409})
      expect(heard).toEqual(['node','node'])
    }finally{stop()}
  })
})
