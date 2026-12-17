import { getRawDatabase, HttpError } from '@synbeat/core'

/** Called only after authenticating the session and independently authorizing its device. */
export function leaveCloudSandbox(sid: string): void {
  const db = getRawDatabase()
  if (db.prepare("SELECT 1 FROM work_assistant_delegations WHERE session_id=? AND execution_kind='hub-private'").get(sid)) {
    throw new HttpError(409, '工作会话使用委派时的云端空间。')
  }
  const cloud = db.prepare('SELECT 1 FROM cloud_sandbox_bindings WHERE session_id=? AND enabled=1').get(sid)
  const unresolved = db.prepare("SELECT 1 FROM cloud_tool_tasks WHERE session_id=? AND node_id LIKE 'cloud-sandbox:%' AND (state IN ('running','cancelling') OR state='interrupted' AND reviewed=0)").get(sid)
  if (unresolved || cloud && db.prepare("SELECT 1 FROM runs WHERE session_id=? AND state IN ('running','cancel_requested','cancel_failed')").get(sid)) throw new HttpError(409, '请先停止云端沙箱任务并检查执行结果，再切换到设备。')
  db.prepare('UPDATE cloud_sandbox_bindings SET enabled=0 WHERE session_id=?').run(sid)
}
