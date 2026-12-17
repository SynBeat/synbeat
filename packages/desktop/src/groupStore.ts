import { DatabaseSync } from 'node:sqlite'
import { chmodSync, existsSync, lstatSync } from 'node:fs'
import { join } from 'node:path'
import type { ExecutorEvent, NodeRunEnvelope } from '@synbeat/types'
import { privateDirectory } from './privateStore.js'

export class GroupStore {
  readonly db:DatabaseSync
  constructor(root:string){
    privateDirectory(root);const path=join(root,'group-node.sqlite')
    if(existsSync(path)){const stat=lstatSync(path);if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1)throw new Error('Unsafe node journal')}
    this.db=new DatabaseSync(path);chmodSync(path,0o600);this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;')
    this.db.exec(`CREATE TABLE IF NOT EXISTS consents(room_id TEXT NOT NULL,agent_id TEXT NOT NULL,name TEXT NOT NULL,workspace_id TEXT NOT NULL DEFAULT '',enabled INTEGER NOT NULL,PRIMARY KEY(room_id,agent_id));
      CREATE TABLE IF NOT EXISTS shared_files(file_key TEXT NOT NULL,path TEXT NOT NULL,sha256 TEXT NOT NULL,PRIMARY KEY(file_key,path,sha256));
      CREATE TABLE IF NOT EXISTS room_permissions(room_id TEXT PRIMARY KEY,mode TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS receipts(run_id TEXT PRIMARY KEY,epoch TEXT NOT NULL,digest TEXT NOT NULL,payload TEXT NOT NULL,state TEXT NOT NULL,sequence INTEGER NOT NULL DEFAULT 0,ack INTEGER NOT NULL DEFAULT 0,manifest TEXT NOT NULL DEFAULT '[]');
      CREATE TABLE IF NOT EXISTS events(run_id TEXT NOT NULL,sequence INTEGER NOT NULL,event TEXT NOT NULL,PRIMARY KEY(run_id,sequence));`)
    if(!(this.db.prepare('PRAGMA table_info(consents)').all() as Array<{name:string}>).some(row=>row.name==='workspace_id'))this.db.exec("ALTER TABLE consents ADD COLUMN workspace_id TEXT NOT NULL DEFAULT ''")
    this.db.exec(`CREATE TABLE IF NOT EXISTS file_spaces(room_id TEXT NOT NULL,agent_id TEXT NOT NULL,workspace_id TEXT NOT NULL,file_key TEXT NOT NULL UNIQUE,PRIMARY KEY(room_id,agent_id,workspace_id));
      INSERT OR IGNORE INTO file_spaces SELECT room_id,agent_id,workspace_id,room_id||':'||agent_id FROM consents WHERE workspace_id!='';`)
    this.db.prepare("UPDATE receipts SET state='interrupted' WHERE state='started'").run()
  }
  fileShared(key:string,path:string,sha256:string){return Boolean(this.db.prepare('SELECT 1 FROM shared_files WHERE file_key=? AND path=? AND sha256=?').get(key,path,sha256))}
  markShared(key:string,files:Array<{path:string;sha256:string}>){for(const file of files)this.db.prepare('INSERT OR IGNORE INTO shared_files VALUES (?,?,?)').run(key,file.path,file.sha256)}
  consent(room:string,agent:string){return this.db.prepare('SELECT * FROM consents WHERE room_id=? AND agent_id=?').get(room,agent) as {room_id:string;agent_id:string;name:string;workspace_id:string;enabled:number}|undefined}
  roomPermissionMode(room:string){const row=this.db.prepare('SELECT mode FROM room_permissions WHERE room_id=?').get(room) as {mode?:string}|undefined;return row?.mode==='auto'||row?.mode==='full'?row.mode:'request'}
  setRoomPermissionMode(room:string,mode:string){if(!['request','auto','full'].includes(mode))throw new Error('Invalid local permission mode.');this.db.prepare('INSERT INTO room_permissions(room_id,mode) VALUES (?,?) ON CONFLICT(room_id) DO UPDATE SET mode=excluded.mode').run(room,mode)}
  consents(){return this.db.prepare('SELECT * FROM consents').all() as Array<{room_id:string;agent_id:string;name:string;workspace_id:string;enabled:number}>}
  allow(room:string,agent:string,name:string,enabled:boolean,workspaceId=this.consent(room,agent)?.workspace_id||''){this.db.prepare('INSERT INTO consents(room_id,agent_id,name,workspace_id,enabled) VALUES (?,?,?,?,?) ON CONFLICT(room_id,agent_id) DO UPDATE SET name=excluded.name,workspace_id=excluded.workspace_id,enabled=excluded.enabled').run(room,agent,name,workspaceId,enabled?1:0)}
  fileSpaces(){return this.db.prepare('SELECT * FROM file_spaces').all() as Array<{room_id:string;agent_id:string;workspace_id:string;file_key:string}>}
  filesKey(room:string,agent:string,workspace:string){
    const existing=this.db.prepare('SELECT file_key FROM file_spaces WHERE room_id=? AND agent_id=? AND workspace_id=?').get(room,agent,workspace)
    if(existing)return String(existing.file_key)
    const previous=this.db.prepare('SELECT 1 FROM file_spaces WHERE room_id=? AND agent_id=?').get(room,agent)
    const key=previous?`${room}:${agent}:${workspace}`:`${room}:${agent}`
    this.db.prepare('INSERT INTO file_spaces VALUES (?,?,?,?)').run(room,agent,workspace,key)
    return key
  }
  receipt(runId:string){return this.db.prepare('SELECT * FROM receipts WHERE run_id=?').get(runId) as {run_id:string;epoch:string;digest:string;payload:string;state:string;sequence:number;ack:number;manifest:string}|undefined}
  begin(run:NodeRunEnvelope){
    if(this.receipt(run.grant.payload.runId))return false
    this.db.prepare("INSERT INTO receipts(run_id,epoch,digest,payload,state) VALUES (?,?,?,?,'started')").run(run.grant.payload.runId,run.epoch,run.grant.payloadDigest,JSON.stringify(run));return true
  }
  event(runId:string,event:ExecutorEvent){
    this.db.exec('BEGIN IMMEDIATE')
    try{const receipt=this.receipt(runId)!;this.db.prepare('INSERT INTO events VALUES (?,?,?)').run(runId,receipt.sequence+1,JSON.stringify(event));this.db.prepare('UPDATE receipts SET sequence=sequence+1 WHERE run_id=?').run(runId);this.db.exec('COMMIT')}catch(error){this.db.exec('ROLLBACK');throw error}
  }
  pending(runId:string){
    const rows=this.db.prepare('SELECT sequence,event FROM events WHERE run_id=? AND sequence>? ORDER BY sequence LIMIT 16').all(runId,this.receipt(runId)!.ack)
    const items:Array<{sequence:number;event:ExecutorEvent}>=[];let size=0
    for(const row of rows){size+=Buffer.byteLength(String(row.event));if(size>1536*1024)break;items.push({sequence:Number(row.sequence),event:JSON.parse(String(row.event)) as ExecutorEvent})}
    return items
  }
  awaitingAck(epoch:string){return this.db.prepare('SELECT run_id FROM receipts WHERE epoch=? AND ack<sequence ORDER BY rowid LIMIT 8').all(epoch).map(row=>String(row.run_id))}
  abandon(runId:string){this.db.prepare("UPDATE receipts SET ack=sequence,state='interrupted' WHERE run_id=?").run(runId)}
  ack(runId:string,sequence:number){this.db.prepare('UPDATE receipts SET ack=MAX(ack,?) WHERE run_id=?').run(sequence,runId)}
  finish(runId:string,state:string,manifest:unknown[]=[]){this.db.prepare('UPDATE receipts SET state=?,manifest=? WHERE run_id=?').run(state,JSON.stringify(manifest),runId)}
  completed(room:string,agent:string){return (this.db.prepare("SELECT * FROM receipts WHERE state='completed' ORDER BY rowid DESC LIMIT 100").all() as unknown as Array<{run_id:string;payload:string;manifest:string}>).filter(row=>{const run=JSON.parse(row.payload) as NodeRunEnvelope;return run.roomId===room&&run.grant.payload.agentId===agent})}
  close(){this.db.close()}
}
