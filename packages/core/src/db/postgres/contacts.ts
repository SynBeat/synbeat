import {PostgresDatabase,type TenantScope} from './client.js'
import {CollaborationStoreError} from './collaboration.js'

export class PostgresContactStore {
  private readonly scope:TenantScope
  constructor(private readonly database:PostgresDatabase,scope:TenantScope){this.scope=Object.freeze({...scope})}
  async list(limit=200,before?:string){
    if(!Number.isInteger(limit)||limit<1||limit>200||before!==undefined&&(!/^[1-9][0-9]{0,18}$/.test(before)||BigInt(before)>9223372036854775807n))
      throw new CollaborationStoreError(422,'联系人分页参数无效。')
    return this.database.withScope(this.scope,async c=>{
      const rows=(await c.query('SELECT * FROM public.synbeat_contact_page($1,$2)',[before??null,limit+1])).rows
      const selected=rows.slice(0,limit)
      return {items:selected.map(({cursor_id,added_at,...row})=>({...row,added_at:added_at.toISOString()})),
        next_cursor:rows.length>limit?selected.at(-1)!.cursor_id as string:null}
    })
  }
  async add(publicId:string){
    return this.database.withScope(this.scope,async c=>{
      const peer=(await c.query('SELECT id,public_id,username FROM public.users WHERE public_id=$1',[publicId])).rows[0]
      if(!peer)throw new CollaborationStoreError(404,'组织成员不存在。')
      if(peer.id===this.scope.userId)throw new CollaborationStoreError(422,'不能把自己添加为联系人。')
      try {await c.query('SELECT public.synbeat_lock_collaboration_users($1::integer[])',[[peer.id]])}
      catch(error){if((error as {code?:string}).code==='42501')throw new CollaborationStoreError(404,'组织成员不存在。');throw error}
      await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,1937337960))',[this.scope.organizationId+':'+this.scope.userId+':'+peer.id])
      await c.query('INSERT INTO public.team_contacts(organization_id,owner_user_id,contact_user_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
        [this.scope.organizationId,this.scope.userId,peer.id])
      const row=(await c.query('SELECT created_at FROM public.team_contacts WHERE organization_id=$1 AND owner_user_id=$2 AND contact_user_id=$3',
        [this.scope.organizationId,this.scope.userId,peer.id])).rows[0]
      return {user_id:peer.public_id,username:peer.username,added_at:row.created_at.toISOString()}
    })
  }
  async remove(publicId:string){
    return this.database.withScope(this.scope,async c=>{
      const peer=(await c.query('SELECT id FROM public.users WHERE public_id=$1',[publicId])).rows[0]
      if(!peer)return {ok:true}
      await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,1937337960))',[this.scope.organizationId+':'+this.scope.userId+':'+peer.id])
      await c.query('DELETE FROM public.team_contacts WHERE organization_id=$1 AND owner_user_id=$2 AND contact_user_id IN(SELECT id FROM public.users WHERE public_id=$3)',
        [this.scope.organizationId,this.scope.userId,publicId])
      return {ok:true}
    })
  }
}
