import type {PoolClient} from 'pg'

export async function isRoutineExecution(c:PoolClient,jobId:string){
  return !!(await c.query(`SELECT 1 FROM public.agent_routine_runs WHERE job_id=$1 OR job_id=(
    SELECT root_job_id FROM public.room_relay_calls WHERE child_job_id=$1)`,[jobId])).rowCount
}
