import { getRawDatabase } from '@synbeat/core'
import type { PrivateLoopPermissionMode } from '@synbeat/types'

/** A preference is valid only for the explicitly selected execution binding. */
export function privatePermissionMode(sessionId:string,consentId:string):PrivateLoopPermissionMode {
  return (getRawDatabase().prepare('SELECT mode FROM private_session_permissions WHERE session_id=? AND consent_id=?').get(sessionId,consentId) as {mode:PrivateLoopPermissionMode}|undefined)?.mode || 'request'
}
export function savePrivatePermissionMode(sessionId:string,consentId:string,mode:PrivateLoopPermissionMode):void {
  getRawDatabase().prepare('INSERT INTO private_session_permissions(session_id,consent_id,mode) VALUES (?,?,?) ON CONFLICT(session_id) DO UPDATE SET consent_id=excluded.consent_id,mode=excluded.mode').run(sessionId,consentId,mode)
}
