import {afterEach,describe,expect,it,vi} from 'vitest'
import type {PostgresDatabase,PostgresExecutionMaintenance} from '@synbeat/core/postgres'
import {PostgresExecutionDispatcher,type PostgresDispatchRuntime} from './postgresExecutionDispatcher.js'

const stores=vi.hoisted(()=>({reconcile:vi.fn(),fireDue:vi.fn(),runNext:vi.fn()}))
vi.mock('./postgresExecutionRunner.js',()=>({PostgresExecutionRunner:class {
  constructor(private readonly store:unknown){}
  runNext(signal:AbortSignal){return stores.runNext(this.store,signal)}
}}))
vi.mock('@synbeat/core/postgres',()=>({
  PostgresWorkflowStore:class {reconcile=stores.reconcile},
  PostgresScheduleStore:class {fireDue=stores.fireDue},
  PostgresExecutionStore:class {constructor(_db:unknown,readonly scope:unknown){}},PostgresPrivateTaskStore:class {},
}))
const workers:PostgresExecutionDispatcher[]=[]
afterEach(async()=>{await Promise.all(workers.splice(0).map(worker=>worker.close()));vi.useRealTimers();vi.clearAllMocks()})
function fixture(runtime?:PostgresDispatchRuntime){
  const maintenance={recoverExpired:vi.fn().mockResolvedValue(0),recoverModelUsage:vi.fn().mockResolvedValue(0),
    expireApprovals:vi.fn().mockResolvedValue(0),recoverToolCalls:vi.fn().mockResolvedValue(0),sweepDevicePresence:vi.fn().mockResolvedValue(0),
    cloudDispatchScopes:vi.fn().mockResolvedValue([]),scheduleScopes:vi.fn().mockResolvedValue([]),
    workflowScopes:vi.fn().mockResolvedValue([{organizationId:'org',userId:1}])}
  const cleanupDeviceFiles=vi.fn().mockResolvedValue(undefined)
  const onError=vi.fn(),worker=new PostgresExecutionDispatcher({database:{} as PostgresDatabase,
    maintenance:maintenance as unknown as PostgresExecutionMaintenance,runtime,workerId:'test',pollMs:50,onError,cleanupDeviceFiles})
  workers.push(worker);return {worker,maintenance,onError,cleanupDeviceFiles}
}
describe('SQL maintenance lifecycle',()=>{
  it('coalesces wakes during discovery without waiting for the idle poll',async()=>{
    vi.useFakeTimers()
    const f=fixture({cloudAvailable:()=>true,prepareFor:vi.fn(),close:vi.fn().mockResolvedValue(undefined)})
    f.maintenance.scheduleScopes.mockRejectedValueOnce(new Error('skip maintenance wake'))
    let finish!:()=>void
    f.maintenance.cloudDispatchScopes.mockImplementationOnce(()=>new Promise<never[]>(resolve=>{finish=()=>resolve([])}))
    f.worker.start()
    f.worker.wake();f.worker.wake()
    finish()
    await vi.advanceTimersByTimeAsync(0)
    expect(f.maintenance.cloudDispatchScopes).toHaveBeenCalledTimes(2)
  })
  it('runs independent jobs for the same actor up to capacity and drains every attempt on shutdown',async()=>{
    vi.useFakeTimers()
    let active=0,peak=0
    stores.runNext.mockImplementation((_store,signal:AbortSignal)=>new Promise(resolve=>{
      active++;peak=Math.max(peak,active)
      signal.addEventListener('abort',()=>{active--;resolve(null)},{once:true})
    }))
    const runtime={cloudAvailable:()=>true,prepareFor:vi.fn(),close:vi.fn().mockResolvedValue(undefined)}
    const f=fixture(runtime)
    f.maintenance.cloudDispatchScopes.mockResolvedValue([{organizationId:'org',userId:1}] as never)
    f.worker.start();await vi.advanceTimersByTimeAsync(500)
    expect(stores.runNext).toHaveBeenCalledTimes(4);expect(peak).toBe(4)
    await f.worker.close();expect(active).toBe(0);expect(runtime.close).toHaveBeenCalledTimes(1)
  })
  it('backs off empty claims instead of spinning on one actor',async()=>{
    vi.useFakeTimers();stores.runNext.mockResolvedValue(null)
    const f=fixture({cloudAvailable:()=>true,prepareFor:vi.fn(),close:vi.fn().mockResolvedValue(undefined)})
    f.maintenance.cloudDispatchScopes.mockResolvedValue([{organizationId:'org',userId:1}] as never)
    f.worker.start();await vi.advanceTimersByTimeAsync(500)
    expect(stores.runNext.mock.calls.length).toBeLessThanOrEqual(12)
  })
  it('recycles a completed slot and gives the next actor a turn',async()=>{
    vi.useFakeTimers();const finishes:((value:unknown)=>void)[]=[]
    stores.runNext.mockImplementation((_store,signal:AbortSignal)=>new Promise(resolve=>{
      finishes.push(resolve);signal.addEventListener('abort',()=>resolve(null),{once:true})
    }))
    const f=fixture({cloudAvailable:()=>true,prepareFor:vi.fn(),close:vi.fn().mockResolvedValue(undefined)})
    f.maintenance.cloudDispatchScopes.mockResolvedValue(Array.from({length:5},(_,i)=>({organizationId:'org',userId:i+1})) as never)
    f.worker.start();await vi.advanceTimersByTimeAsync(100)
    expect(stores.runNext).toHaveBeenCalledTimes(4)
    finishes[0]({state:'completed'});await vi.advanceTimersByTimeAsync(100)
    expect(stores.runNext).toHaveBeenCalledTimes(5)
    expect(stores.runNext.mock.calls[4][0].scope.userId).toBe(5)
  })
  it('recovers and reconciles manual workflows without admitting cloud work when no runtime is configured',async()=>{
    vi.useFakeTimers();const f=fixture();f.maintenance.scheduleScopes.mockResolvedValue([{organizationId:'org',userId:1}] as never);f.worker.start();await vi.advanceTimersByTimeAsync(100)
    expect(f.worker.available()).toBe(false)
    expect(f.worker.deviceAvailable()).toBe(true)
    expect(f.maintenance.expireApprovals).toHaveBeenCalledTimes(1)
    expect(f.maintenance.recoverExpired).toHaveBeenCalledTimes(1)
    expect(f.maintenance.recoverModelUsage).toHaveBeenCalledTimes(1)
    expect(f.maintenance.recoverToolCalls).toHaveBeenCalledTimes(1)
    // Which computers are online is worked out from timed-out heartbeats, so it is part of the same periodic round.
    expect(f.maintenance.sweepDevicePresence).toHaveBeenCalledTimes(1)
    expect(f.cleanupDeviceFiles).toHaveBeenCalledTimes(1)
    expect(stores.reconcile).toHaveBeenCalledWith(8,false)
    expect(f.maintenance.cloudDispatchScopes).not.toHaveBeenCalled()
    expect(f.maintenance.scheduleScopes).toHaveBeenCalledTimes(1)
    expect(stores.fireDue).toHaveBeenCalledWith(8,false)
    await f.worker.close();await vi.advanceTimersByTimeAsync(6000)
    expect(f.maintenance.expireApprovals).toHaveBeenCalledTimes(1)
    expect(f.worker.deviceAvailable()).toBe(false)
    expect(()=>f.worker.start()).toThrow('cannot restart')
  })
  it('continues maintenance when dispatch discovery fails and drains the runtime once',async()=>{
    vi.useFakeTimers();const runtime={cloudAvailable:()=>true,prepareFor:vi.fn(),close:vi.fn().mockResolvedValue(undefined)}
    const f=fixture(runtime);f.maintenance.cloudDispatchScopes.mockRejectedValue(new Error('unavailable'))
    f.worker.start();await vi.advanceTimersByTimeAsync(100)
    expect(f.worker.available()).toBe(false);expect(f.onError).toHaveBeenCalledWith('discovery')
    expect(f.maintenance.expireApprovals).toHaveBeenCalledTimes(1)
    expect(stores.reconcile).toHaveBeenCalledWith(8,true)
    await Promise.all([f.worker.close(),f.worker.close()]);expect(runtime.close).toHaveBeenCalledTimes(1)
  })
  it('isolates failed schedule actors so other actors and workflow maintenance progress',async()=>{
    vi.useFakeTimers();const f=fixture({cloudAvailable:()=>true,prepareFor:vi.fn(),close:vi.fn().mockResolvedValue(undefined)})
    f.maintenance.scheduleScopes.mockResolvedValue([{organizationId:'org',userId:1},{organizationId:'org',userId:2}] as never)
    stores.fireDue.mockRejectedValueOnce(new Error('actor revoked')).mockResolvedValue(undefined)
    f.worker.start();await vi.advanceTimersByTimeAsync(100)
    expect(stores.fireDue).toHaveBeenCalledTimes(2);expect(stores.reconcile).toHaveBeenCalledWith(8,true)
    expect(f.onError).toHaveBeenCalledWith('maintenance')
  })
})
