import { nativeSubmissionTitle } from '@synbeat/types'
import type { DatabaseSync } from 'node:sqlite'
import type { NativeHistoryMessage, NativeHistoryLink, NativeRuntimeSelection, NativeRuntimeRunGrant, NativeRuntimeTask, NativeRuntimeTaskReport, NativeRuntimeTaskContent, NativeRuntimeTaskView } from '@synbeat/types'
import { nativeRuntimeGrantBoundary } from '@synbeat/security'
import { emptyNativeTaskContent } from './nativeTaskContent.js'

export type NativeTaskOutcome = NativeRuntimeTaskReport['outcome']
export interface NativeTaskReceipt {
  id: string; organization_id: string; owner_user_id: number; node_id: string; node_epoch: string
  agent_id: string; workspace_ref: string; boundary: string; task_json: string
  state: 'claimed' | NativeTaskOutcome; reported: number; review: number
  /** The process tree was never confirmed stopped, so the work may still be running. */
  quarantine: number
}

/** What a result awaiting review holds. A running task holds its agent and its folder.
 * So does a result whose process tree was not confirmed stopped. A result whose process
 * did stop holds only its own chat: the turn may have changed files, and its owner checks
 * that there. The chat is the one named in the task, next to the agent that owns it. */
const held = `(((agent_id=? OR workspace_ref=?) AND (state='claimed' OR quarantine=1)) OR ((agent_id=? AND json_extract(task_json,'$.sessionId')=?) AND (state='unknown' OR review=1)))
  AND json_extract(task_json,'$.reviewedAt') IS NULL`

/** Stored in the private profile DB, never in a tool workspace. No credentials or imported transcripts. */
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
      CREATE TABLE IF NOT EXISTS native_history_links (
        agent_id TEXT NOT NULL,session_id TEXT NOT NULL,node_id TEXT NOT NULL,workspace_ref TEXT NOT NULL,
        connection_id TEXT NOT NULL,revision INTEGER NOT NULL,harness TEXT NOT NULL,link TEXT NOT NULL,
        PRIMARY KEY(agent_id,session_id));
      CREATE TABLE IF NOT EXISTS native_task_submissions (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, session_id TEXT NOT NULL, task_json TEXT NOT NULL, message TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS native_submissions_conversation ON native_task_submissions(agent_id,session_id);`)
    const columns = db.prepare('PRAGMA table_info(native_task_receipts)').all().map(row => (row as { name: string }).name)
    if (!columns.includes('quarantine')) {
      // Rows written before the distinction existed cannot be classified. They keep holding as they did.
      db.exec("ALTER TABLE native_task_receipts ADD COLUMN quarantine INTEGER NOT NULL DEFAULT 0; UPDATE native_task_receipts SET quarantine=1 WHERE state='unknown' OR (state='claimed' AND review=1)")
    }
  }
  get(id: string) {
    this.assertOpen()
    return this.db.prepare('SELECT * FROM native_task_receipts WHERE id=?').get(id) as unknown as NativeTaskReceipt | undefined
  }
  saveContent(id: string, content: NativeRuntimeTaskContent) {
    if (!this.get(id)) throw new Error('Native task receipt missing.')
    this.db.prepare('INSERT INTO native_task_content(id,content_json) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET content_json=excluded.content_json').run(id, JSON.stringify(content))
  }
  matchesSubmission(task:NativeRuntimeTask,message:string){
    this.assertOpen()
    const row=this.db.prepare('SELECT task_json,message FROM native_task_submissions WHERE id=? AND agent_id=? AND session_id=?')
      .get(task.id,task.agentId,task.sessionId)
    if(!row||row.message!==message)return false
    const saved=JSON.parse(String(row.task_json)) as NativeRuntimeTask
    return saved.nodeId===task.nodeId&&saved.connectionId===task.connectionId&&saved.workspaceRef===task.workspaceRef
  }
  submitted(task: NativeRuntimeTask, message: string) {
    this.assertOpen()
    const old = this.db.prepare('SELECT agent_id,session_id,message FROM native_task_submissions WHERE id=?').get(task.id) as { agent_id: string; session_id: string; message: string } | undefined
    if (old && (old.agent_id !== task.agentId || old.session_id !== task.sessionId || old.message !== message)) throw new Error('Native submission cannot be rewritten.')
    this.db.prepare('INSERT INTO native_task_submissions VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET task_json=excluded.task_json')
      .run(task.id, task.agentId, task.sessionId, JSON.stringify(task), message)
  }
  linkHistory(selection:NativeRuntimeSelection,node:string,workspace:string,harness:string,link:NativeHistoryLink,sourceTitle?:string){
    this.assertOpen()
    // Never change the runtime behind a chat that has already submitted work.
    const result=this.db.prepare(`INSERT INTO native_history_links SELECT ?,?,?,?,?,?,?,?
      WHERE NOT EXISTS(SELECT 1 FROM native_task_submissions WHERE agent_id=? AND session_id=?)`)
      .run(selection.agentId,selection.sessionId,node,workspace,selection.connectionId,selection.bindingRevision,harness,
        JSON.stringify(link.mode==='resume' && sourceTitle && sourceTitle!==link.id ? {...link,sourceTitle}:link),selection.agentId,selection.sessionId)
    if(!result.changes)throw Error('A new chat is required.')
  }
  historyLink(selection:NativeRuntimeSelection,node:string,workspace:string,harness:string):NativeHistoryLink|undefined{
    this.assertOpen()
    const row=this.db.prepare('SELECT * FROM native_history_links WHERE agent_id=? AND session_id=?').get(selection.agentId,selection.sessionId)
    if(!row)return
    if(row.node_id!==node||row.workspace_ref!==workspace||row.connection_id!==selection.connectionId||
        row.revision!==selection.bindingRevision||row.harness!==harness)throw Error('Native history scope changed.')
    // A display label is not part of the execution binding or its fingerprint.
    const {sourceTitle: _title,...link}=JSON.parse(String(row.link))
    return link
  }
  refreshHistoryTitle(agent:string,session:string,id:string,title:string){
    this.assertOpen()
    if(!title||title===id)return
    // Refresh previously imported chats only after an authorized, matching read.
    this.db.prepare(`UPDATE native_history_links SET link=json_set(link,'$.sourceTitle',?)
      WHERE agent_id=? AND session_id=? AND json_extract(link,'$.mode')='resume'
        AND json_extract(link,'$.id')=? AND json_extract(link,'$.sourceTitle') IS NOT ?`)
      .run(title,agent,session,id,title)
  }
  reconnectHistory(selection:NativeRuntimeSelection,link:NativeHistoryLink,generation:number){
    this.assertOpen()
    const result=this.db.prepare(`UPDATE native_history_links SET link=json_set(link,'$.credentialGeneration',?)
      WHERE agent_id=? AND session_id=? AND connection_id=? AND revision=? AND harness='codex'
        AND json_extract(link,'$.id')=? AND json_extract(link,'$.credentialGeneration')=?`)
      .run(generation,selection.agentId,selection.sessionId,selection.connectionId,selection.bindingRevision,link.id,link.credentialGeneration)
    if(!result.changes)throw Error('History link changed during confirmation.')
  }
  historyStarted(agent:string,session:string,id:string){
    this.assertOpen()
    const update=this.db.prepare(`UPDATE native_history_links SET link=json_set(link,'$.activeId',?)
      WHERE agent_id=? AND session_id=? AND (json_extract(link,'$.activeId') IS NULL OR json_extract(link,'$.activeId')=?)`)
    if(!update.run(id,agent,session,id).changes)throw Error('Native history identity changed.')
  }
  firstSubmission(agent:string,session:string){
    this.assertOpen()
    const row=this.db.prepare("SELECT json_extract(task_json,'$.createdAt') AS created,message FROM native_task_submissions WHERE agent_id=? AND session_id=? ORDER BY rowid LIMIT 1")
      .get(agent,session)
    return row?{at:Date.parse(String(row.created)),message:String(row.message)}:undefined
  }
  // Compare complete turns, not individual lines. The CLI stores the same prompt
  // and plain reply for each local task, which already has richer tool and timing
  // blocks here. A CLI-only turn may occur before, between or after those tasks.
  externalMessages(agent:string,session:string,messages:NativeHistoryMessage[]){
    this.assertOpen()
    if(!messages.length)return []
    const rows=this.db.prepare(`SELECT s.id,s.message,json_extract(s.task_json,'$.createdAt') AS created,
      json_extract(coalesce(r.task_json,s.task_json),'$.endedAt') AS ended
      FROM native_task_submissions s LEFT JOIN native_task_receipts r ON r.id=s.id
      WHERE s.agent_id=? AND s.session_id=? ORDER BY s.rowid DESC LIMIT 80`).all(agent,session)
    if(!rows.length)return messages
    const normalize=(s:string)=>s.replaceAll('\r\n','\n').trim()
    const tasks=rows.reverse().map(row=>({
      id:String(row.id),start:Date.parse(String(row.created)),end:Date.parse(String(row.ended)),
      text:normalize(String(row.message).length>6000?String(row.message).slice(0,6000)+'…':String(row.message))
    }))
    const result:NativeHistoryMessage[]=[]
    let position=-1,local=true // a bounded preview can start mid-turn
    for(const message of messages){
      if(message.role==='user'){
        const text=normalize(message.text),at=message.at
        // Codex timestamps have one-second precision. For older undated CLI
        // records, consume one matching submission at most once and in order.
        const match=tasks.findIndex((task,i)=>i>position&&task.text===text&&
          (at==null||at>=task.start-999&&at<=(Number.isFinite(task.end)?task.end:task.start+120000)))
        local=match>=0
        if(local)position=match
        else if(at!=null)while(position+1<tasks.length&&tasks[position+1].start<=at)position++
      }
      if(!local)result.push(position<0?message:{...message,afterTaskId:tasks[position].id})
    }
    return result
  }
  importedOriginals(harness:string,ids:string[]){
    this.assertOpen()
    const rows=this.db.prepare(`SELECT json_extract(link,'$.id') AS id FROM native_history_links
      WHERE harness=? AND json_extract(link,'$.mode')='resume' AND json_extract(link,'$.id') IN (SELECT value FROM json_each(?))`).all(harness,JSON.stringify(ids))
    return new Set(rows.map(r=>String(r.id)))
  }
  linkedConnections(agent:string){
    this.assertOpen()
    return new Map(this.db.prepare('SELECT session_id,connection_id FROM native_history_links WHERE agent_id=?').all(agent)
      .map(row=>[String(row.session_id),String(row.connection_id)]))
  }
  folderForSession(agent:string,session:string){
    this.assertOpen()
    return (this.db.prepare(`SELECT json_extract(task_json,'$.workspaceRef') AS workspaceRef,
      json_extract(task_json,'$.connectionId') AS connectionId,json_extract(task_json,'$.nodeId') AS nodeId
      FROM native_task_submissions WHERE agent_id=? AND session_id=? ORDER BY rowid DESC LIMIT 1`).get(agent,session)
      ??this.db.prepare(`SELECT workspace_ref AS workspaceRef,connection_id AS connectionId,node_id AS nodeId
        FROM native_history_links WHERE agent_id=? AND session_id=?`).get(agent,session))
  }
  folderHistory(agent:string,session?:string):import('@synbeat/types').NativeRemoteFolders['history']{
    this.assertOpen()
    // Only the most recent folder represents a legacy chat that spanned directories.
    // For a directory restore, seek the two conversation indexes without reading
    // titles, message bodies or unrelated chats. The history menu still lists all rows.
    const args=session===undefined?[agent]:[agent,session]
    const where=session===undefined?'agent_id=?':'agent_id=? AND session_id=?'
    const linked=this.db.prepare(`SELECT session_id AS sessionId,workspace_ref AS workspaceRef,connection_id AS connectionId,node_id AS nodeId,json_extract(link,'$.mode') AS historyMode FROM native_history_links WHERE ${where} ORDER BY rowid DESC`).all(...args)
    const latest=session===undefined?'rowid IN (SELECT max(rowid) FROM native_task_submissions WHERE agent_id=? GROUP BY session_id) ORDER BY rowid DESC'
      :where+' ORDER BY rowid DESC LIMIT 1'
    const submitted=this.db.prepare(`SELECT session_id AS sessionId,json_extract(task_json,'$.workspaceRef') AS workspaceRef,
      json_extract(task_json,'$.connectionId') AS connectionId,json_extract(task_json,'$.nodeId') AS nodeId
      FROM native_task_submissions WHERE ${latest}`).all(...args)
    const sessions=new Set(submitted.map(row=>row.sessionId))
    const modes=new Map(linked.map(row=>[row.sessionId,row.historyMode]))
    return [...submitted.map(row=>modes.has(row.sessionId)?{...row,historyMode:modes.get(row.sessionId)}:row),
      ...linked.filter(row=>!sessions.has(row.sessionId))] as import('@synbeat/types').NativeRemoteFolders['history']
  }
  // Enrich only SynBeat chats which have a verified resume link. Opening a menu
  // never scans CLI history or reads external transcripts.
  titledFolderHistory(agent:string):import('@synbeat/types').NativeChatScope[]{
    const history=this.folderHistory(agent)
    const labels=new Map<string,{sourceTitle:string;submissionTitle?:string}>()
    for(const row of this.db.prepare(`SELECT l.session_id, json_extract(l.link,'$.sourceTitle') AS title,
        (SELECT message FROM native_task_submissions s WHERE s.agent_id=l.agent_id
          AND s.session_id=l.session_id ORDER BY s.rowid LIMIT 1) AS first_message
      FROM native_history_links l WHERE l.agent_id=? AND json_extract(l.link,'$.mode')='resume'
        AND json_extract(l.link,'$.sourceTitle') IS NOT NULL`).iterate(agent)){
      labels.set(String(row.session_id),{sourceTitle:String(row.title),
        ...(typeof row.first_message==='string'?{submissionTitle:nativeSubmissionTitle(row.first_message)}:{})})
    }
    return history.map(row=>({...row,...labels.get(row.sessionId)}))
  }
  pendingSubmissions(agentId: string, sessionId: string) {
    this.assertOpen()
    return (this.db.prepare(`SELECT s.task_json,s.message FROM native_task_submissions s LEFT JOIN native_task_receipts r ON r.id=s.id
      WHERE s.agent_id=? AND s.session_id=? AND r.id IS NULL AND json_extract(s.task_json,'$.state') IN ('queued','running','cancelling') LIMIT 20`)
      .all(agentId, sessionId) as Array<{ task_json: string; message: string }>).map(row => ({ task: JSON.parse(row.task_json) as NativeRuntimeTask, message: row.message }))
  }
  views(agentId:string,sessionId:string,before?:string,only?:string):NativeRuntimeTaskView[]{
    this.assertOpen()
    // Page task IDs once, then read only the selected content. A submission may
    // exist without a local receipt, and compact tasks may have only a receipt.
    const page=only?'WITH page AS (SELECT ? AS id,0 AS created)':`WITH history AS (
      SELECT id,json_extract(task_json,'$.createdAt') AS created FROM native_task_submissions
        WHERE agent_id=? AND session_id=?
      UNION ALL
      SELECT id,json_extract(task_json,'$.createdAt') FROM native_task_receipts r
        WHERE agent_id=? AND json_extract(task_json,'$.sessionId')=?
        AND NOT EXISTS (SELECT 1 FROM native_task_submissions s WHERE s.id=r.id)
    ), page AS (
      SELECT id,created FROM history
      WHERE ? IS NULL OR (created,id)<(SELECT created,id FROM history WHERE id=?)
      ORDER BY created DESC,id DESC LIMIT 20
    )`
    const rows=this.db.prepare(`${page}
    SELECT coalesce(r.task_json,s.task_json) AS metadata,r.state,r.review,s.message,c.content_json
      FROM page LEFT JOIN native_task_receipts r ON r.id=page.id
      LEFT JOIN native_task_submissions s ON s.id=page.id
      LEFT JOIN native_task_content c ON c.id=page.id
      WHERE r.id IS NOT NULL OR s.id IS NOT NULL
      ORDER BY page.created,page.id`).all(...(only?[only]:[agentId,sessionId,agentId,sessionId,before??null,before??null]))
    return rows.map(row=>{
      const task=JSON.parse(String(row.metadata)) as NativeRuntimeTask
      if(task.agentId!==agentId||task.sessionId!==sessionId)throw Error('Native history scope mismatch.')
      if(row.state){
        task.state=task.reviewedAt?'cancelled':row.review?'unknown':row.state==='claimed'?'running':row.state as NativeRuntimeTask['state']
        task.requiresReview=Boolean(row.review)
      }
      return {task,...(typeof row.message==='string'?{requestText:row.message}:{}),
        content:row.content_json?JSON.parse(String(row.content_json)) as NativeRuntimeTaskContent:emptyNativeTaskContent(),
        approvals:[],controllable:false}
    })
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
      const busy = this.db.prepare(`SELECT 1 FROM native_task_receipts WHERE organization_id=? AND owner_user_id=? AND ${held} LIMIT 1`)
        .get(grant.organizationId, grant.ownerUserId, grant.agentId, grant.workspaceRef, grant.agentId, task.sessionId)
      this.db.prepare(`INSERT INTO native_task_receipts
        (id,organization_id,owner_user_id,node_id,node_epoch,agent_id,workspace_ref,boundary,task_json,state)
        VALUES (?,?,?,?,?,?,?,?,?,?)`).run(grant.runId, grant.organizationId, grant.ownerUserId, grant.nodeId,
        grant.nodeEpoch, grant.agentId, grant.workspaceRef, boundary, JSON.stringify(task), busy || blocked ? 'failed' : 'claimed')
      const receipt = this.get(grant.runId)!
      this.db.exec('COMMIT')
      return { fresh: true, receipt }
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
  }
  /** `unconfirmedStop` records that the process tree was never confirmed stopped. */
  finish(id: string, outcome: NativeTaskOutcome, unconfirmedStop = true) {
    const old = this.get(id)
    if (!old || !['completed','failed','cancelled','unknown'].includes(outcome)) throw new Error('Invalid native outcome.')
    if (old.state === outcome) return
    if (old.state !== 'claimed') throw new Error('Native outcome cannot be rewritten.')
    this.db.prepare('UPDATE native_task_receipts SET state=?,review=?,quarantine=? WHERE id=?').run(outcome, Number(outcome === 'unknown'), Number(outcome === 'unknown' && unconfirmedStop), id)
  }
  /** Mark lost attempts uncertain after host recovery. This does not prove detached processes stopped. */
  recoverStopped(organizationId: string, ownerUserId: number) {
    this.assertOpen()
    this.db.prepare("UPDATE native_task_receipts SET state='unknown',review=1,quarantine=1 WHERE organization_id=? AND owner_user_id=? AND state='claimed'").run(organizationId, ownerUserId)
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
  /** Whether new native work is held. Without a chat, only what holds the agent or the
   * folder is reported: a running task, or one whose process may still be running. With
   * a chat, a stopped result of that chat awaiting review is included. */
  blocks(agentId: string, workspaceRef = '', sessionId = '') {
    this.assertOpen()
    return Boolean(this.db.prepare(`SELECT 1 FROM native_task_receipts WHERE ${held} LIMIT 1`).get(agentId, workspaceRef, agentId, sessionId))
  }
  reviewed(task: NativeRuntimeTask, release?: () => void) {
    const row = this.get(task.id)
    if (row?.state === 'claimed' || typeof task.reviewedAt !== 'string' || !Number.isFinite(Date.parse(task.reviewedAt)) || task.state !== 'cancelled' || task.requiresReview !== false) throw new Error('Invalid native review.')
    const submission = this.db.prepare('SELECT task_json FROM native_task_submissions WHERE id=?').get(task.id) as {task_json:string}|undefined
    const source = row ?? submission
    if (!source) throw new Error('Missing native submission.')
    const old = JSON.parse(source.task_json) as NativeRuntimeTask
    if (!row && old.state!=='unknown' && !old.reviewedAt) throw new Error('Unconfirmed native task state.')
    if (old.id !== task.id || old.agentId !== task.agentId || old.sessionId !== task.sessionId || old.nodeId !== task.nodeId || old.connectionId !== task.connectionId || old.workspaceRef !== task.workspaceRef) throw new Error('Native review target changed.')
    // Stage both writes before releasing the other journal. Its release is
    // idempotent if the profile database fails to commit and the owner retries.
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const metadata=JSON.stringify(task)
      if(submission)this.db.prepare('UPDATE native_task_submissions SET task_json=? WHERE id=?').run(metadata,task.id)
      // An expired delivery may have no receipt. Preserve the original outcome.
      if(row)this.db.prepare('UPDATE native_task_receipts SET task_json=?,review=0,quarantine=0,reported=1 WHERE id=?').run(metadata,task.id)
      release?.()
      this.db.exec('COMMIT')
    }catch(error){
      this.db.exec('ROLLBACK')
      throw error
    }
  }
  requireReview(id: string) {
    this.assertOpen()
    this.db.prepare("UPDATE native_task_receipts SET review=1 WHERE id=? AND json_extract(task_json,'$.reviewedAt') IS NULL").run(id)
  }
  busyAgents() {
    this.assertOpen()
    return this.db.prepare("SELECT DISTINCT agent_id FROM native_task_receipts WHERE (state='claimed' OR quarantine=1) AND json_extract(task_json,'$.reviewedAt') IS NULL").all().map(row => String(row.agent_id))
  }
}
