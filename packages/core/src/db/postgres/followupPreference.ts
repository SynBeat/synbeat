import type {PoolClient} from 'pg'

/** Internal port: owner must come from an authorized target or an RLS-visible plan. */
export async function followupPreference(c:PoolClient,agentId:string,owner:number,actor:number) {
  await c.query("SELECT set_config('synbeat.user_id',$1,true)",[String(owner)])
  const row=(await c.query('SELECT followups_enabled AS enabled,followups_version AS version FROM public.agents WHERE id=$1 FOR SHARE',[agentId])).rows[0] as {enabled:boolean;version:number}|undefined
  await c.query("SELECT set_config('synbeat.user_id',$1,true)",[String(actor)])
  return row
}
