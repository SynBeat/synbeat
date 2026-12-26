import {randomUUID} from 'node:crypto'

/** Identity established by the ticket request's full device authentication. */
export interface NodeSession {
  nodeId:string; epoch:string; token:string; userId:number; organizationId:string
}
export interface NodeChannel {
  send(frame:Record<string,unknown>):void
  /** Ask the peer to close; the socket layer closes it for real afterwards. */
  close(reason:'replaced'|'revoked'|'idle'|'unauthorized'):void
}
export const NODE_TICKET_MS=30_000

/** In-memory and single-instance by design: a live channel exists only in the
 * process that accepted it. A ticket is a one-time, short-lived capability to
 * open one channel, so the long-lived node token never appears in a URL. */
export class NodeChannels {
  private readonly tickets=new Map<string,{session:NodeSession;expires:number}>()
  private readonly channels=new Map<string,NodeChannel>()
  constructor(private readonly maxTickets=256){}

  issue(session:NodeSession):string {
    for(const [id,ticket] of this.tickets)if(ticket.expires<=Date.now())this.tickets.delete(id)
    if(this.tickets.size>=this.maxTickets)throw new Error('Too many pending node channel tickets.')
    const ticket=randomUUID()
    this.tickets.set(ticket,{session,expires:Date.now()+NODE_TICKET_MS})
    return ticket
  }
  /** Consumes the ticket whether or not it is still valid. */
  redeem(ticket:unknown,nodeId:string):NodeSession|undefined {
    if(typeof ticket!=='string'||!ticket||typeof nodeId!=='string')return
    const entry=this.tickets.get(ticket)
    this.tickets.delete(ticket)
    if(!entry||entry.expires<=Date.now()||entry.session.nodeId!==nodeId)return
    return entry.session
  }
  /** One delivery channel per node. A replacement closes its predecessor first. */
  attach(session:NodeSession,channel:NodeChannel){
    this.channels.get(session.nodeId)?.close('replaced')
    this.channels.set(session.nodeId,channel)
  }
  detach(nodeId:string,channel:NodeChannel){
    if(this.channels.get(nodeId)===channel)this.channels.delete(nodeId)
  }
  has(nodeId:string){return this.channels.has(nodeId)}
  get size(){return this.channels.size}
  /** Signals a connected node. Returns whether anyone is listening. */
  wake(nodeId:string){
    const channel=this.channels.get(nodeId)
    if(!channel)return false
    channel.send({type:'wake'})
    return true
  }
  /** Revocation and epoch rotation take effect at once, not on the next frame. */
  drop(nodeId:string){
    const channel=this.channels.get(nodeId)
    if(!channel)return false
    this.channels.delete(nodeId)
    channel.close('revoked')
    return true
  }
  /** The process is stopping: every node returns to polling at once instead of
   * waiting for its next poll to fail. How many sockets were closed. */
  dropAll(){
    const channels=[...this.channels.values()]
    this.channels.clear()
    for(const channel of channels)channel.close('replaced')
    return channels.length
  }
}
