import {describe,it,expect,vi} from 'vitest'
import type {Pool,PoolClient} from 'pg'
import {postgresTransaction,withPostgresDiagnostics,type PostgresTransactionTiming} from './client.js'

function fixture(failCommit=false) {
  const client={query:vi.fn(async(sql:string)=>{
    if(sql==='COMMIT'&&failCommit)throw new Error('commit failed')
    return {command:sql,rows:[],rowCount:0}
  }),on:vi.fn(),off:vi.fn(),release:vi.fn()}
  return {client,pool:{connect:vi.fn(async()=>client)} as unknown as Pool}
}
describe('transaction diagnostics',()=>{
  it('measures scoped transactions without exposing query text or affecting commit',async()=>{
    const {pool,client}=fixture(),events:PostgresTransactionTiming[]=[]
    const result=await withPostgresDiagnostics({jobId:'job',attempt:2},event=>{events.push(event);throw new Error('observer')},()=>
      postgresTransaction(pool,async c=>{await c.query('secret fixture query');return 'saved'}))
    expect(result).toBe('saved')
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({jobId:'job',attempt:2,queryCount:1,outcome:'committed'})
    expect(JSON.stringify(events)).not.toContain('secret')
    for(const field of ['poolWaitMs','workMs','queryMs','commitMs'] as const)expect(events[0][field]).toBeGreaterThanOrEqual(0)
    expect(client.query.mock.calls.map(call=>call[0])).toEqual(['BEGIN','secret fixture query','COMMIT'])
    expect(client.release).toHaveBeenCalledTimes(1)
  })
  it('keeps rollback and commit failure observable without retrying work',async()=>{
    const {pool,client}=fixture(true),events:PostgresTransactionTiming[]=[]
    const work=vi.fn(async(c:PoolClient)=>{await c.query('write');return 1})
    await expect(withPostgresDiagnostics({jobId:'failed',attempt:1},e=>events.push(e),()=>postgresTransaction(pool,work))).rejects.toThrow('commit failed')
    expect(work).toHaveBeenCalledTimes(1)
    expect(client.query.mock.calls.map(call=>call[0])).toEqual(['BEGIN','write','COMMIT','ROLLBACK'])
    expect(events[0].outcome).toBe('failed')
  })
  it('isolates concurrent task diagnostics and leaves unobserved clients unchanged',async()=>{
    const a=fixture(),b=fixture(),events:PostgresTransactionTiming[]=[]
    await Promise.all([a,b].map((f,i)=>withPostgresDiagnostics({jobId:String(i),attempt:1},e=>events.push(e),()=>postgresTransaction(f.pool,async c=>{await c.query('read')}))))
    expect(events.map(e=>e.jobId).sort()).toEqual(['0','1'])
    await postgresTransaction(a.pool,async c=>{expect(c).toBe(a.client)})
    expect(events).toHaveLength(2)
  })
})
