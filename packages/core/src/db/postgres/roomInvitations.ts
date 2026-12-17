import {createHash,randomBytes} from 'node:crypto'
import {PostgresDatabase,type TenantScope} from './client.js'
import {CollaborationStoreError} from './collaboration.js'

export class PostgresRoomInvitationStore {
  private readonly scope:TenantScope
  constructor(private readonly database:PostgresDatabase,scope:TenantScope){this.scope=Object.freeze({...scope})}
  private async call(action:string,target:string,reference:string|null=null,combined=false):Promise<Record<string,any>> {
    return this.database.withScope(this.scope,async c=>(await c.query('SELECT public.synbeat_room_invitation($1,$2,$3,$4) AS result',[action,target,reference,combined])).rows[0].result)
      .catch(error=>{
        const code=(error as {code?:string}).code
        if(code==='42501')throw new CollaborationStoreError(403,'邀请权限已失效，或此邀请仅供组织成员使用。')
        if(code==='P0002')throw new CollaborationStoreError(404,'群邀请不存在或无权访问。')
        if(code==='P0001')throw new CollaborationStoreError(409,'邀请已使用、撤销、过期或授权已变化，请重新生成。')
        if(code==='22023')throw new CollaborationStoreError(422,'群邀请参数无效。')
        throw error
      })
  }
  private hash(code:string){
    if(typeof code!=='string'||!/^[A-Za-z0-9_-]{32}$/.test(code.trim()))throw new CollaborationStoreError(422,'请输入有效的群邀请码。')
    return createHash('sha256').update(code.trim()).digest('hex')
  }
  async create(roomId:string,combined=false){
    const code=randomBytes(24).toString('base64url')
    return {...await this.call('create',roomId,this.hash(code),combined),code}
  }
  list(roomId:string){return this.call('list',roomId)}
  revoke(roomId:string,id:string){return this.call('revoke',roomId,id)}
  preview(code:string){return this.call('preview',this.hash(code))}
  accept(code:string){return this.call('accept',this.hash(code))}
}
