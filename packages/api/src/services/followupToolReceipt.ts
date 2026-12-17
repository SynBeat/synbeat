import { createHash } from 'node:crypto'
import { getRawDatabase, HttpError } from '@synbeat/core'
import type { FollowupAction } from '@synbeat/types'

/** Validate current authority before calling this; receipts never restore revoked access. */
export function followupToolReceipt<T>(runKey: string, callId: string, operation: FollowupAction, execute: () => T): T {
  if (typeof callId !== 'string' || !callId || callId.length > 256) throw new HttpError(422, '跟进工具调用标识无效。')
  const db = getRawDatabase(), digest = createHash('sha256').update(JSON.stringify(Object.fromEntries(Object.entries(operation).sort(([a], [b]) => a.localeCompare(b))))).digest('hex')
  return db.transaction(() => {
    const previous = db.prepare('SELECT digest,result_json FROM followup_tool_receipts WHERE run_key=? AND call_id=?').get(runKey, callId) as { digest: string; result_json: string } | undefined
    if (previous) {
      if (previous.digest !== digest) throw new HttpError(409, '同一次工具调用不能更改参数。')
      return JSON.parse(previous.result_json) as T
    }
    const result = execute()
    db.prepare('INSERT INTO followup_tool_receipts VALUES (?,?,?,?)').run(runKey, callId, digest, JSON.stringify(result))
    return result
  }).immediate()
}
export function stageFollowupResult(runKey: string, action: FollowupAction) {
  getRawDatabase().prepare('INSERT INTO followup_check_results VALUES (?,?) ON CONFLICT(run_key) DO UPDATE SET result_json=excluded.result_json').run(runKey, JSON.stringify(action))
  return { status: 'recorded', message: '检查结论已记录，运行成功结束后才会发布通知。' }
}
export function followupCheckResult(runKey: string): FollowupAction | undefined {
  const row = getRawDatabase().prepare('SELECT result_json FROM followup_check_results WHERE run_key=?').get(runKey) as { result_json: string } | undefined
  return row ? JSON.parse(row.result_json) : undefined
}
