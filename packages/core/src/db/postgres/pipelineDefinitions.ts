import {createHash,randomUUID} from 'node:crypto'
import type {PoolClient} from 'pg'
import {validateGraph,type PipelineGraph} from '../../engine/graph.js'
import {PostgresDatabase,type TenantScope} from './client.js'
import {ExecutionStoreError} from './executions.js'
import {PostgresWorkflowStore} from './workflows.js'
import {workflowLoops} from './workflowLoops.js'
import {validateWorkflowJoins} from './workflowData.js'

const missing=()=>new ExecutionStoreError(404,'流程模板不存在或无权访问。')
const invalid=()=>new ExecutionStoreError(422,'流程模板参数无效。')
const conflict=()=>new ExecutionStoreError(409,'流程模板已变化，请刷新后重试。')
const canonical=(v:any):any=>Array.isArray(v)?v.map(canonical):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,canonical(v[k])])):v
function content(name:unknown,value:unknown){
  if(typeof name!=='string'||!name.trim()||name.length>160||name.includes('\0'))throw invalid()
  let serialized:string
  try{serialized=JSON.stringify(value)}catch{throw invalid()}
  if(!serialized||Buffer.byteLength(serialized)>128*1024||serialized.includes('\\u0000')||!value||typeof value!=='object')throw invalid()
  const graph=JSON.parse(serialized) as PipelineGraph
  if(!Array.isArray(graph.stations)||!Array.isArray(graph.edges)||graph.stations.length>64||graph.edges.length>128)throw invalid()
  try{validateGraph(graph,{validateJoins:graph=>validateWorkflowJoins(workflowLoops(graph).forward)})}catch(error){throw new ExecutionStoreError(422,error instanceof Error?error.message:'流程图无效。')}
  return {name:name.trim(),graph}
}

/** Definitions are private to their creator; room instances share only their pinned snapshot. */
export class PostgresPipelineDefinitionStore {
  private readonly scope:TenantScope
  constructor(private readonly database:PostgresDatabase,scope:TenantScope){this.scope=Object.freeze({...scope})}
  private mutate<T>(work:(c:PoolClient)=>Promise<T>){return this.database.withScope(this.scope,async c=>{
    await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,1937337960))',[this.scope.organizationId+':'+this.scope.userId])
    await c.query('SELECT public.synbeat_lock_execution_users($1::integer[])',[[this.scope.userId]])
    return work(c)
  })}
  private async row(c:PoolClient,id:string){const row=(await c.query('SELECT * FROM public.pipeline_definitions WHERE id=$1 FOR UPDATE',[id])).rows[0];if(!row)throw missing();return row}
  private async event(c:PoolClient,id:string,version:number,kind:string){await c.query(`INSERT INTO public.pipeline_definition_events(id,organization_id,user_id,definition_id,version,kind)
    VALUES($1,$2,$3,$4,$5,$6)`,[randomUUID(),this.scope.organizationId,this.scope.userId,id,version,kind])}
  private async snapshot(c:PoolClient,id:string,version:number,name:string,graph:PipelineGraph){await c.query(`INSERT INTO public.pipeline_definition_versions(organization_id,user_id,definition_id,version,name,graph)
    VALUES($1,$2,$3,$4,$5,$6::jsonb)`,[this.scope.organizationId,this.scope.userId,id,version,name,JSON.stringify(graph)])}
  async create(input:{name:string;stations_graph:unknown;request_id:string}){
    const value=content(input.name,input.stations_graph)
    if(typeof input.request_id!=='string'||!/^[a-zA-Z0-9_-]{16,100}$/.test(input.request_id))throw invalid()
    const hash=createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex')
    const id=await this.mutate(async c=>{
      const prior=(await c.query('SELECT id,payload_hash FROM public.pipeline_definitions WHERE request_id=$1',[input.request_id])).rows[0]
      if(prior){if(prior.payload_hash!==hash)throw conflict();return prior.id as string}
      if(((await c.query('SELECT 1 FROM public.pipeline_definitions WHERE archived_at IS NULL LIMIT 200')).rowCount??0)>=200)throw new ExecutionStoreError(409,'活动流程模板最多 200 个。')
      const id=randomUUID()
      await c.query('INSERT INTO public.pipeline_definitions(id,organization_id,user_id,name,request_id,payload_hash) VALUES($1,$2,$3,$4,$5,$6)',[id,this.scope.organizationId,this.scope.userId,value.name,input.request_id,hash])
      await this.snapshot(c,id,1,value.name,value.graph);await this.event(c,id,1,'created');return id
    })
    return this.get(id)
  }
  async get(id:string,version?:number){
    if(version!==undefined&&(!Number.isInteger(version)||version<1||version>200))throw invalid()
    return this.database.withScope(this.scope,async c=>{
      const row=(await c.query(`SELECT d.*,v.name AS snapshot_name,v.graph,v.version AS snapshot_version,u.username FROM public.pipeline_definitions d
        JOIN public.pipeline_definition_versions v ON v.definition_id=d.id AND v.version=coalesce($2::integer,d.version)
        JOIN public.users u ON u.id=d.user_id WHERE d.id=$1`,[id,version??null])).rows[0]
      if(!row)throw missing()
      return {id:row.id as string,name:row.snapshot_name as string,version:row.snapshot_version as number,revision:row.revision as number,current_version:row.version as number,
        stations_graph:row.graph as PipelineGraph,created_by:row.username as string,archived_at:row.archived_at?.toISOString()??null,
        created_at:row.created_at.toISOString() as string,updated_at:row.updated_at.toISOString() as string,storage_backend:'postgres' as const}
    })
  }
  async list(input:{name?:string;includeArchived?:boolean;limit?:number;offset?:number}={}){
    const limit=input.limit??50,offset=input.offset??0
    if(!Number.isInteger(limit)||limit<1||limit>100||!Number.isInteger(offset)||offset<0||offset>10000||input.name&&input.name.length>160)throw invalid()
    return this.database.withScope(this.scope,async c=>{
      const rows=(await c.query(`SELECT d.id,d.name,d.version,d.revision,d.archived_at,d.created_at,d.updated_at,u.username AS created_by,
        (SELECT count(*)::integer FROM jsonb_array_elements(v.graph->'stations') s WHERE s->>'type' IN ('agent_task','human_task','approval_task','wait_task') OR s->>'type' IS NULL) AS station_count
        FROM public.pipeline_definitions d JOIN public.pipeline_definition_versions v ON v.definition_id=d.id AND v.version=d.version JOIN public.users u ON u.id=d.user_id
        WHERE ($1::boolean OR d.archived_at IS NULL) AND ($2::text IS NULL OR strpos(lower(d.name),lower($2))>0)
        ORDER BY d.created_at DESC,d.id LIMIT $3 OFFSET $4`,[input.includeArchived??false,input.name??null,limit+1,offset])).rows
      return {items:rows.slice(0,limit),next_offset:rows.length>limit?offset+limit:null}
    })
  }
  async update(id:string,input:{revision:number;name:string;stations_graph:unknown}){
    const value=content(input.name,input.stations_graph)
    await this.mutate(async c=>{
      const row=await this.row(c,id);if(row.revision!==input.revision||row.archived_at||row.version>=200)throw conflict()
      await this.snapshot(c,id,row.version+1,value.name,value.graph)
      await c.query('UPDATE public.pipeline_definitions SET name=$2,version=version+1,revision=revision+1,updated_at=clock_timestamp() WHERE id=$1',[id,value.name])
      await this.event(c,id,row.version+1,'updated')
    });return this.get(id)
  }
  async retire(id:string,revision:number,restore=false){
    await this.mutate(async c=>{
      const row=await this.row(c,id);if(row.revision!==revision)throw conflict()
      if(Boolean(row.archived_at)===!restore)return
      if(restore&&((await c.query('SELECT 1 FROM public.pipeline_definitions WHERE archived_at IS NULL LIMIT 200')).rowCount??0)>=200)throw conflict()
      await c.query(`UPDATE public.pipeline_definitions SET archived_at=CASE WHEN $2::boolean THEN NULL ELSE clock_timestamp() END,
        revision=revision+1,updated_at=clock_timestamp() WHERE id=$1`,[id,restore])
      await this.event(c,id,row.version,restore?'restored':'retired')
    });return this.get(id)
  }
  async history(id:string){await this.get(id);return this.database.withScope(this.scope,async c=>({items:(await c.query(
    'SELECT id,version,kind,created_at FROM public.pipeline_definition_events WHERE definition_id=$1 ORDER BY sequence DESC LIMIT 200',[id])).rows}))}
  async createRun(id:string,input:{definition_version:number;workspace_id:string;request_id:string}){
    const definition=await this.get(id,input.definition_version)
    if(definition.archived_at)throw conflict()
    const room=await this.database.withScope(this.scope,async c=>(await c.query('SELECT id FROM public.team_rooms WHERE workspace_id=$1',[input.workspace_id])).rows[0]?.id as string|undefined)
    if(!room)throw new ExecutionStoreError(404,'请选择已加入的群空间。')
    return new PostgresWorkflowStore(this.database,this.scope).create(room,{title:definition.name,graph:definition.stations_graph,request_id:input.request_id},'process',
      {definitionId:id,definitionVersion:definition.version})
  }
}
