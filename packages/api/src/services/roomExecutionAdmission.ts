import { getRawDatabase } from '@synbeat/core'

export const ROOM_EXECUTION_CAPACITY = 4
export const ROOM_ADMISSION_LEASE_MS = 45_000

/** Durable group scheduling only; a waiting dispatch retains its device, not a global slot. */
export class RoomExecutionAdmission {
  constructor(private readonly now = () => Date.now()) {}
  private get db() { return getRawDatabase() }
  private get until() { return new Date(this.now() + ROOM_ADMISSION_LEASE_MS).toISOString() }
  private prune() {
    // Live claimed deliveries retain their reservations even if their SSE observer loses its lease.
    this.db.prepare(`DELETE FROM room_execution_admissions WHERE lease_until<=?
      AND NOT EXISTS (SELECT 1 FROM desktop_execution_runs r WHERE r.run_id=room_execution_admissions.run_id
        AND r.state IN ('claimed','cancel_requested') AND r.lease_until>?)`).run(new Date(this.now()).toISOString(),new Date(this.now()).toISOString())
  }
  reserveJob(jobId:string,nodeId:string|undefined,owner:string):'reserved'|'capacity'|'agent_busy' {
    return this.db.transaction(()=>{
      this.prune()
      if(nodeId&&this.db.prepare('SELECT 1 FROM room_execution_admissions a JOIN team_room_agent_jobs held ON held.id=a.job_id JOIN team_room_agent_jobs incoming ON incoming.id=? WHERE a.node_id=? AND held.agent_id=incoming.agent_id AND a.id<>?').get(jobId,nodeId,`job:${jobId}`))return 'agent_busy'
      const old=this.db.prepare('SELECT lease_owner FROM room_execution_admissions WHERE id=?').get(`job:${jobId}`) as {lease_owner:string}|undefined
      if(old)return old.lease_owner===owner?'reserved':'capacity'
      const count=this.db.prepare('SELECT COUNT(*) AS n FROM room_execution_admissions WHERE slot_held=1').get() as {n:number}
      if(count.n>=ROOM_EXECUTION_CAPACITY)return 'capacity'
      this.db.prepare('INSERT INTO room_execution_admissions(id,job_id,node_id,lease_owner,lease_until) VALUES (?,?,?,?,?)').run(`job:${jobId}`,jobId,nodeId||null,owner,this.until)
      return 'reserved'
    }).immediate()
  }
  bindRun(jobId:string,runId:string,nodeId:string|undefined) {
    const row=this.db.prepare('SELECT node_id FROM room_execution_admissions WHERE job_id=?').get(jobId) as {node_id:string|null}|undefined
    if(!row)return // Legacy/direct callers have no runner admission.
    if(row.node_id!==(nodeId||null))throw new Error('Room execution target changed after admission')
    this.db.prepare('UPDATE room_execution_admissions SET run_id=? WHERE job_id=?').run(runId,jobId)
  }
  heartbeat(jobId:string,owner:string) { this.db.prepare('UPDATE room_execution_admissions SET lease_until=? WHERE job_id=? AND lease_owner=?').run(this.until,jobId,owner) }
  waitForDevice(runId:string) { this.db.prepare('UPDATE room_execution_admissions SET slot_held=0 WHERE run_id=?').run(runId) }
  /** Called synchronously in the same transaction as a device claim. */
  admitRun(runId:string,nodeId:string):boolean {
    this.prune()
    const row=this.db.prepare('SELECT id,node_id,slot_held FROM room_execution_admissions WHERE run_id=?').get(runId) as {id:string;node_id:string|null;slot_held:number}|undefined
    if(row?.node_id!==undefined&&row.node_id!==nodeId)return false
    if(this.db.prepare("SELECT 1 FROM desktop_execution_runs WHERE node_id=? AND run_id<>? AND agent_id=(SELECT agent_id FROM desktop_execution_runs WHERE run_id=?) AND state IN ('claimed','cancel_requested')").get(nodeId,runId,runId))return false
    if(row?.slot_held)return true
    const count=this.db.prepare('SELECT COUNT(*) AS n FROM room_execution_admissions WHERE slot_held=1').get() as {n:number}
    if(count.n>=ROOM_EXECUTION_CAPACITY)return false
    if(row)this.db.prepare('UPDATE room_execution_admissions SET slot_held=1,lease_until=? WHERE id=?').run(this.until,row.id)
    else {
      this.db.prepare('INSERT INTO room_execution_admissions(id,node_id,run_id,lease_owner,lease_until) VALUES (?,?,?,?,?)').run(`run:${runId}`,nodeId,runId,`node:${nodeId}`,this.until)
    }
    return true
  }
  renewRun(runId:string) { this.db.prepare('UPDATE room_execution_admissions SET lease_until=? WHERE run_id=?').run(this.until,runId) }
  releaseRun(runId:string) { this.db.prepare('DELETE FROM room_execution_admissions WHERE run_id=?').run(runId) }
  releaseJob(jobId:string,owner?:string) {
    if(owner)this.db.prepare('DELETE FROM room_execution_admissions WHERE job_id=? AND lease_owner=?').run(jobId,owner)
    else this.db.prepare('DELETE FROM room_execution_admissions WHERE job_id=?').run(jobId)
  }
}
