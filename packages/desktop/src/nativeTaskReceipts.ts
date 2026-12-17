import type { DatabaseSync } from 'node:sqlite'
import type { NativeRuntimeRunGrant, NativeRuntimeTask, NativeRuntimeTaskReport, NativeRuntimeTaskContent, NativeRuntimeTaskView } from '@synbeat/types'
import { nativeRuntimeGrantBoundary } from '@synbeat/security'
import { emptyNativeTaskContent } from './nativeTaskContent.js'

export type NativeTaskOutcome = NativeRuntimeTaskReport['outcome']
export interface NativeTaskReceipt {
  id: string; organization_id: string; owner_user_id: number; node_id: string; node_epoch: string
  agent_id: string; workspace_ref: string; boundary: string; task_json: string
  state: 'claimed' | NativeTaskOutcome; reported: number; review: number
}

/** Stored in the private profile DB, never in a tool workspace. No credentials or native history. */
export class NativeTaskReceipts {
  constructor(private readonly db: DatabaseSync, private readonly assertOpen = () => {}) {
    db.exec(`CREATE TABLE IF NOT EXISTS native_task_receipts (
      id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, owner_user_id INTEGER NOT NULL,
      node_id TEXT NOT NULL, node_epoch TEXT NOT NULL, agent_id TEXT NOT NULL, workspace_ref TEXT NOT NULL,
      boundary TEXT NOT NULL, task_json TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('claimed','completed','failed','cancelled','unknown')),
      reported INTEGER NOT NULL DEFAULT 0, review INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS native_task_outbox ON native_task_receipts(node_id,node_epoch,reported);
      CREATE TABLE IF NOT EXISTS native_task_content (id TEXT PRIMARY KEY REFERENCES native_task_receipts(id), content_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS native_task_submissions (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, session_id TEXT NOT NULL, task_json TEXT NOT NULL, message TEXT NOT NULL);`)
  }
  get(id: string) {
    this.assertOpen()
    return this.db.prepare('SELECT * FROM native_task_receipts WHERE id=?').get(id) as unknown as NativeTaskReceipt | undefined
  }
  saveContent(id: string, content: NativeRuntimeTaskContent) {
    if (!this.get(id)) throw new Error('Native task receipt missing.')
    this.db.prepare('INSERT INTO native_task_content(id,content_json) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET content_json=excluded.content_json').run(id, JSON.stringify(content))
  }
  submitted(task: NativeRuntimeTask, message: string) {
    this.assertOpen()
    const old = this.db.prepare('SELECT agent_id,session_id,message FROM native_task_submissions WHERE id=?').get(task.id) as { agent_id: string; session_id: string; message: string } | undefined
    if (old && (old.agent_id !== task.agentId || old.session_id !== task.sessionId || old.message !== message)) throw new Error('Native submission cannot be rewritten.')
    this.db.prepare('INSERT INTO native_task_submissions VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET task_json=excluded.task_json')
      .run(task.id, task.agentId, task.sessionId, JSON.stringify(task), message)
  }
  pendingSubmissions(agentId: string, sessionId: string) {
    this.assertOpen()
    return (this.db.prepare(`SELECT s.task_json,s.message FROM native_task_submissions s LEFT JOIN native_task_receipts r ON r.id=s.id
      WHERE s.agent_id=? AND s.session_id=? AND r.id IS NULL AND json_extract(s.task_json,'$.state') IN ('queued','running','cancelling') LIMIT 20`)
      .all(agentId, sessionId) as Array<{ task_json: string; message: string }>).map(row => ({ task: JSON.parse(row.task_json) as NativeRuntimeTask, message: row.message }))
  }
  views(agentId: string, sessionId: string): NativeRuntimeTaskView[] {
    this.assertOpen()
    const rows = this.db.prepare(`SELECT r.*, c.content_json FROM native_task_receipts r LEFT JOIN native_task_content c ON c.id=r.id
      WHERE r.agent_id=? AND json_extract(r.task_json,'$.sessionId')=? ORDER BY r.rowid DESC LIMIT 20`).all(agentId, sessionId) as unknown as Array<NativeTaskReceipt & { content_json: string | null }>
    const receipts: NativeRuntimeTaskView[] = rows.reverse().map(row => ({
      task: { ...JSON.parse(row.task_json) as NativeRuntimeTask, state: JSON.parse(row.task_json).reviewedAt ? 'cancelled' : row.review ? 'unknown' : row.state === 'claimed' ? 'running' : row.state, requiresReview: Boolean(row.review) },
      content: row.content_json ? JSON.parse(row.content_json) as NativeRuntimeTaskContent : emptyNativeTaskContent(), approvals: [], controllable: false,
    }))
    const submissions = this.db.prepare('SELECT task_json,message FROM native_task_submissions WHERE agent_id=? AND session_id=? ORDER BY rowid DESC LIMIT 20')
      .all(agentId, sessionId) as Array<{ task_json: string; message: string }>
    for (const row of submissions) {
      const task = JSON.parse(row.task_json) as NativeRuntimeTask
      const receipt = receipts.find(view => view.task.id === task.id)
      if (receipt) receipt.requestText = row.message
      else receipts.push({ task, requestText: row.message, content: emptyNativeTaskContent(), approvals: [], controllable: false })
    }
    return receipts.sort((a, b) => a.task.createdAt.localeCompare(b.task.createdAt)).slice(-20)
  }
  claim(grant: NativeRuntimeRunGrant, task: NativeRuntimeTask, blocked = false) {
    this.assertOpen()
    const boundary = nativeRuntimeGrantBoundary(grant)
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const old = this.get(grant.runId)
      if (old) {
        if (old.boundary !== boundary) throw new Error('Native task receipt boundary changed.')
        this.db.exec('COMMIT')
        return { fresh: false, receipt: old }
      }
      const busy = this.db.prepare(`SELECT 1 FROM native_task_receipts WHERE organization_id=? AND owner_user_id=?
        AND (agent_id=? OR workspace_ref=?) AND (state IN ('claimed','unknown') OR review=1) AND json_extract(task_json,'$.reviewedAt') IS NULL LIMIT 1`)
        .get(grant.organizationId, grant.ownerUserId, grant.agentId, grant.workspaceRef)
      this.db.prepare(`INSERT INTO native_task_receipts
        (id,organization_id,owner_user_id,node_id,node_epoch,agent_id,workspace_ref,boundary,task_json,state)
        VALUES (?,?,?,?,?,?,?,?,?,?)`).run(grant.runId, grant.organizationId, grant.ownerUserId, grant.nodeId,
        grant.nodeEpoch, grant.agentId, grant.workspaceRef, boundary, JSON.stringify(task), busy || blocked ? 'failed' : 'claimed')
      const receipt = this.get(grant.runId)!
      this.db.exec('COMMIT')
      return { fresh: true, receipt }
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
  }
  finish(id: string, outcome: NativeTaskOutcome) {
    const old = this.get(id)
    if (!old || !['completed','failed','cancelled','unknown'].includes(outcome)) throw new Error('Invalid native outcome.')
    if (old.state === outcome) return
    if (old.state !== 'claimed') throw new Error('Native outcome cannot be rewritten.')
    this.db.prepare('UPDATE native_task_receipts SET state=?,review=? WHERE id=?').run(outcome, Number(outcome === 'unknown'), id)
  }
  /** Mark lost attempts uncertain after host recovery; this does not prove detached processes stopped. */
  recoverStopped(organizationId: string, ownerUserId: number) {
    this.assertOpen()
    this.db.prepare("UPDATE native_task_receipts SET state='unknown',review=1 WHERE organization_id=? AND owner_user_id=? AND state='claimed'").run(organizationId, ownerUserId)
  }
  pending(organizationId: string, ownerUserId: number, nodeId: string, epoch: string) {
    this.assertOpen()
    return this.db.prepare(`SELECT * FROM native_task_receipts WHERE organization_id=? AND owner_user_id=?
      AND node_id=? AND node_epoch=? AND reported=0 AND state<>'claimed' ORDER BY rowid LIMIT 64`)
      .all(organizationId, ownerUserId, nodeId, epoch) as unknown as NativeTaskReceipt[]
  }
  acknowledge(id: string, state: string) {
    const row = this.get(id)
    if (row && JSON.parse(row.task_json).reviewedAt) return
    if (!row || row.state === 'claimed' || (state !== row.state && state !== 'unknown')) throw new Error('Invalid native report acknowledgement.')
    this.db.prepare('UPDATE native_task_receipts SET reported=1,review=MAX(review,?) WHERE id=?').run(Number(state === 'unknown'), id)
  }
  blocks(agentId: string, workspaceRef = '') {
    this.assertOpen()
    return Boolean(this.db.prepare("SELECT 1 FROM native_task_receipts WHERE (agent_id=? OR workspace_ref=?) AND (state IN ('claimed','unknown') OR review=1) AND json_extract(task_json,'$.reviewedAt') IS NULL LIMIT 1").get(agentId, workspaceRef))
  }
  reviewed(task: NativeRuntimeTask) {
    const row = this.get(task.id)
    if (!row || row.state === 'claimed' || typeof task.reviewedAt !== 'string' || !Number.isFinite(Date.parse(task.reviewedAt)) || task.state !== 'cancelled' || task.requiresReview !== false) throw new Error('Invalid native review.')
    const old = JSON.parse(row.task_json) as NativeRuntimeTask
    if (old.agentId !== task.agentId || old.sessionId !== task.sessionId || old.nodeId !== task.nodeId || old.connectionId !== task.connectionId || old.workspaceRef !== task.workspaceRef) throw new Error('Native review target changed.')
    // Retain the original local outcome; only the presentation and execution block change.
    this.db.prepare('UPDATE native_task_receipts SET task_json=?,review=0,reported=1 WHERE id=?').run(JSON.stringify(task), task.id)
  }
  requireReview(id: string) {
    this.assertOpen()
    this.db.prepare("UPDATE native_task_receipts SET review=1 WHERE id=? AND json_extract(task_json,'$.reviewedAt') IS NULL").run(id)
  }
  busyAgents() {
    this.assertOpen()
    return this.db.prepare("SELECT DISTINCT agent_id FROM native_task_receipts WHERE (state IN ('claimed','unknown') OR review=1) AND json_extract(task_json,'$.reviewedAt') IS NULL").all().map(row => String(row.agent_id))
  }
}
