import {Cron} from 'croner'
import {ExecutionStoreError,type ScheduleTiming} from '@synbeat/core/postgres'

/** Pure timing policy: never imports the legacy SQLite scheduler. */
export const postgresScheduleTiming:ScheduleTiming=(expression,timezone,endsAt,now)=>{
  try {
    new Intl.DateTimeFormat('en-US',{timeZone:timezone})
    if(expression.trim().split(/\s+/).length!==5)throw new Error('请使用五段 cron 表达式。')
    if(endsAt!==null&&(!/(Z|[+-]\d\d:\d\d)$/.test(endsAt)||!Number.isFinite(Date.parse(endsAt))))throw new Error('截止时间须包含时区。')
    const timer=new Cron(expression,{timezone,paused:true}),times=timer.nextRuns(100,now)
    if(times.some((d,i)=>i>0&&d.getTime()-times[i-1].getTime()<15*60_000))throw new Error('执行间隔不能短于 15 分钟。')
    const next=times[0]
    return !next||endsAt!==null&&next.getTime()>Date.parse(endsAt)?null:next
  } catch(error){throw new ExecutionStoreError(422,'定时设置无效：'+(error instanceof Error?error.message:String(error)))}
}
