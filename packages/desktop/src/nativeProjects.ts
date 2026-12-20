import {randomUUID} from 'node:crypto'
import {homedir,tmpdir} from 'node:os'
import {basename,isAbsolute,parse,relative,resolve,sep} from 'node:path'
import {realpathSync} from 'node:fs'
import type {DatabaseSync} from 'node:sqlite'
import type {NativeProjectList} from '@synbeat/types'
import type {DiscoveredProject} from './nativeHistory.js'
import {workspaceIdentity} from './workspaceResume.js'

type Kind='codex'|'claude-code'
export type ProjectScope={connection:string;kind:Kind;node:string;generation:number}
type Candidate=ProjectScope&{id:string;path:string;identity:string}
type Saved=Candidate&{agent:string;grant_id:string;workspace_id:string}
export const projectRef=(connection:string,id:string)=>'native-project:'+connection+':'+id
const matches=(a:ProjectScope,b:ProjectScope)=>a.connection===b.connection&&a.node===b.node&&a.kind===b.kind&&a.generation===b.generation
const contains=(a:string,b:string)=>{const r=relative(a,b);return !r||!isAbsolute(r)&&r!=='..'&&!r.startsWith('..'+sep)}

// Neither discovery nor selecting a CLI project inserts a shared local_workspace or file grant.
export class NativeProjects{
  private readonly candidates=new Map<string,Candidate>()
  constructor(private db:DatabaseSync,private check:()=>void){
    db.exec(`CREATE TABLE IF NOT EXISTS native_project_access(
      connection TEXT PRIMARY KEY,kind TEXT NOT NULL,node TEXT NOT NULL,generation INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS native_project_grants(
      grant_id TEXT PRIMARY KEY,agent TEXT NOT NULL,connection TEXT NOT NULL,kind TEXT NOT NULL,node TEXT NOT NULL,
      generation INTEGER NOT NULL,id TEXT NOT NULL,workspace_id TEXT NOT NULL,path TEXT NOT NULL,identity TEXT NOT NULL,
      UNIQUE(agent,connection,id));`)
  }
  restricted(path:string){
    this.check()
    return Boolean(this.db.prepare(`SELECT 1 FROM local_workspaces w WHERE w.path=? AND (
      EXISTS(SELECT 1 FROM pending_folder_grants p WHERE p.workspace_id=w.id AND p.read_only=1)
      OR EXISTS(SELECT 1 FROM agent_workspace_grants g WHERE g.workspace_id=w.id AND g.read_only=1))`).get(path))
  }
  scope(connection:string){
    this.check()
    return this.db.prepare('SELECT * FROM native_project_access WHERE connection=?').get(connection) as ProjectScope|undefined
  }
  revoke(connection:string){
    this.check()
    this.db.prepare('DELETE FROM native_project_access WHERE connection=?').run(connection)
    for(const [id,c] of this.candidates)if(c.connection===connection)this.candidates.delete(id)
  }
  allow(scope:ProjectScope){
    this.revoke(scope.connection)
    this.db.prepare('INSERT INTO native_project_access VALUES (?,?,?,?)').run(scope.connection,scope.kind,scope.node,scope.generation)
  }
  assert(scope:ProjectScope){
    const allowed=this.scope(scope.connection)
    if(!allowed||!matches(allowed,scope))throw Error('Native project access changed')
  }
  catalog(scope:ProjectScope,rows:DiscoveredProject[],validate:(path:string)=>string,agent?:string){
    this.assert(scope)
    const list:NativeProjectList={enabled:true,projects:[]}
    const seen=new Set<string>()
    for(const {folder,updatedAt,directoryOnly} of rows){
      if(list.projects.length===100)break
      if(seen.has(folder))continue
      seen.add(folder)
      try{
        if(!isAbsolute(folder)||folder.startsWith('\\\\')||folder.startsWith('//'))continue
        const path=validate(folder)
        if(resolve(folder)!==path||contains(path,homedir())||parse(path).root===path||
           contains(realpathSync(tmpdir()),path)||path.split(sep).some(p=>p.startsWith('.')&&p!=='.')||
           (process.platform==='win32'?[process.env.SystemRoot,process.env.ProgramFiles,process.env.ProgramData].some(p=>p&&contains(p,path)):
             ['/etc','/usr','/bin','/sbin','/System','/Library','/var','/private'].some(p=>contains(p,path))))continue
        const identity=workspaceIdentity(path)
        const saved=this.db.prepare('SELECT id,agent FROM native_project_grants WHERE connection=? AND node=? AND kind=? AND generation=? AND path=? AND identity=? ORDER BY agent=? DESC LIMIT 1')
          .get(scope.connection,scope.node,scope.kind,scope.generation,path,identity,agent??null)
        const id=saved?String(saved.id):[...this.candidates.values()].find(c=>matches(c,scope)&&c.identity===identity)?.id??randomUUID()
        const candidate={...scope,id,path,identity}
        this.candidates.delete(id)
        this.candidates.set(id,candidate)
        list.projects.push({id,name:basename(path),location:path,updatedAt,...(directoryOnly?{directoryOnly:true}:{}),...(agent&&saved?.agent===agent?{previouslySelected:true}:{})})
      }catch{continue}
    }
    while(this.candidates.size>512)this.candidates.delete(this.candidates.keys().next().value!)
    return list
  }
  selected(scope:ProjectScope,id:string,agent:string,restore:boolean){
    this.assert(scope)
    const item=restore?this.db.prepare('SELECT * FROM native_project_grants WHERE agent=? AND connection=? AND id=?').get(agent,scope.connection,id) as Saved|undefined:this.candidates.get(id)
    // A fresh selection must come from this connection's local discovery results.
    // Only restore may look up an existing agent grant directly.
    if(!item||!matches(scope,item)||workspaceIdentity(item.path)!==item.identity)return undefined
    return item
  }
  save(agent:string,grant:string,item:Candidate|Saved){
    this.assert(item)
    if(workspaceIdentity(item.path)!==item.identity)throw Error('Project changed')
    this.db.prepare(`INSERT INTO native_project_grants VALUES(?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(agent,connection,id) DO UPDATE SET grant_id=excluded.grant_id`).run(grant,agent,item.connection,item.kind,item.node,item.generation,item.id,projectRef(item.connection,item.id),item.path,item.identity)
  }
  grant(agent:string,id:string){
    this.check()
    const row=this.db.prepare('SELECT * FROM native_project_grants WHERE agent=? AND grant_id=?').get(agent,id) as Saved|undefined
    if(!row)return
    this.assert(row)
    return {...row,node_id:row.node,workspace_identity:row.identity,read_only:0}
  }
}