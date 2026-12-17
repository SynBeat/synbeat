import { beforeEach, afterEach, describe, expect, it } from 'vitest'
import { closeDatabase, getRawDatabase, initDatabase } from '@synbeat/core'
import { RoomExecutionAdmission, ROOM_ADMISSION_LEASE_MS } from './roomExecutionAdmission.js'

let time=Date.now(),admissions:RoomExecutionAdmission
beforeEach(()=>{closeDatabase();initDatabase(':memory:');time=Date.now();admissions=new RoomExecutionAdmission(()=>time)})
afterEach(()=>closeDatabase())

describe('durable group execution admission',()=>{
  it('shares four slots across independent coordinators and releases only the matching owner',()=>{
    const another=new RoomExecutionAdmission(()=>time)
    for(let i=0;i<4;i++)expect(admissions.reserveJob(`job-${i}`,undefined,'first')).toBe('reserved')
    expect(another.reserveJob('next',undefined,'second')).toBe('capacity')
    another.releaseJob('job-0','second')
    expect(another.reserveJob('next',undefined,'second')).toBe('capacity')
    admissions.releaseJob('job-0','first')
    expect(another.reserveJob('next',undefined,'second')).toBe('reserved')
  })
  it('allows independent jobs on the same device while sharing the global execution budget',()=>{
    expect(admissions.reserveJob('room-a','node','runner')).toBe('reserved')
    admissions.bindRun('room-a','run-a','node');admissions.waitForDevice('run-a')
    expect(admissions.reserveJob('room-b','node','runner')).toBe('reserved')
    admissions.bindRun('room-b','run-b','node');admissions.waitForDevice('run-b')
    for(let i=0;i<4;i++)expect(admissions.reserveJob(`cloud-${i}`,undefined,'runner')).toBe('reserved')
    expect(admissions.admitRun('run-a','node')).toBe(false)
    admissions.releaseJob('cloud-0');admissions.releaseJob('cloud-1')
    expect(admissions.admitRun('run-a','node')).toBe(true)
    expect(admissions.admitRun('run-b','node')).toBe(true)
    expect(admissions.reserveJob('extra',undefined,'runner')).toBe('capacity')
  })
  it('recovers abandoned preparation reservations after their lease, with heartbeat renewal',()=>{
    admissions.reserveJob('stale','node','dead')
    time+=ROOM_ADMISSION_LEASE_MS-1;admissions.heartbeat('stale','dead')
    time+=2
    expect(admissions.reserveJob('stale','node','new')).toBe('capacity')
    time+=ROOM_ADMISSION_LEASE_MS
    expect(admissions.reserveJob('stale','node','new')).toBe('reserved')
  })
  it('does not evict a device that still holds a live claimed execution lease',()=>{
    admissions.reserveJob('job','node','runner');admissions.bindRun('job','run','node')
    getRawDatabase().prepare(`INSERT INTO desktop_execution_runs(run_id,organization_id,room_id,agent_id,node_id,state,payload_json,lease_until,created_at,expires_at)
      VALUES ('run','org','room','agent','node','claimed','{}',?,?,?)`).run(new Date(time+2*ROOM_ADMISSION_LEASE_MS).toISOString(),new Date(time).toISOString(),new Date(time+600_000).toISOString())
    time+=ROOM_ADMISSION_LEASE_MS+1
    expect(admissions.reserveJob('job','node','new')).toBe('capacity')
  })
  it('fences target changes between preparation and dispatch',()=>{
    admissions.reserveJob('job','node-a','runner')
    expect(()=>admissions.bindRun('job','run','node-b')).toThrow('target changed')
    admissions.bindRun('job','run','node-a');admissions.waitForDevice('run')
    expect(admissions.admitRun('run','node-b')).toBe(false)
    expect(admissions.admitRun('run','node-a')).toBe(true)
  })
})
