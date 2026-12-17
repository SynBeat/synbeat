import type { PoolClient } from 'pg'

// Only the original actor's latest failed occurrence may be replayed. A relay
// child has no occurrence of its own. Follow-ups are disabled after firing.
export async function roomScheduleRetries(c: PoolClient, room: string, actor: number, ids: string[], lock = false) {
  if (!ids.length) return []
  return (await c.query(`SELECT j.id, r.schedule_id, r.notification, s.kind, s.agent_owner_user_id, s.followups_version
    FROM public.execution_jobs j
    JOIN public.execution_schedule_runs r ON r.job_id=j.id
    JOIN public.execution_schedules s ON s.id=r.schedule_id
    WHERE j.id=ANY($1::text[]) AND j.room_id=$2 AND s.room_id=$2 AND j.user_id=$3 AND s.user_id=$3
      AND j.state='failed' AND j.agent_id=s.agent_id AND j.prompt=s.instructions
      AND j.authorization_snapshot=s.authorization_snapshot AND j.membership_version=s.membership_version
      AND s.cancelled_at IS NULL AND s.blocked_reason IS NULL AND (s.ends_at IS NULL OR s.ends_at>clock_timestamp())
      AND (s.enabled OR s.kind='followup')
      AND NOT EXISTS(SELECT 1 FROM public.execution_schedule_runs newer WHERE newer.schedule_id=s.id AND newer.scheduled_at>r.scheduled_at)
      AND NOT EXISTS(SELECT 1 FROM public.execution_jobs child WHERE child.retry_of=j.id)
      AND NOT EXISTS(SELECT 1 FROM public.execution_schedule_checks k WHERE k.job_id=j.id)
      AND (s.kind<>'followup' OR (SELECT count(*) FROM public.execution_schedule_runs u
        JOIN public.execution_schedules p ON p.id=u.schedule_id WHERE p.room_id=$2 AND p.kind='followup'
        AND u.job_id IS NOT NULL AND u.queued_at >= date_trunc('day',clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') < 20)
    ${lock ? 'FOR UPDATE OF s' : ''}`, [ids, room, actor])).rows
}
