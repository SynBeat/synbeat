export const MAX_STEERING_CHARS = 16000
type Delivery = { message:string; mode:'steer'|'follow_up'; requestId:string }
/** Native acknowledgement and consumption can arrive in either order. Local
 * and cloud loops use this same boundary before splitting conversation history. */
export class RuntimeSteeringQueue {
  private readonly pending:Delivery[]=[]
  private readonly early:Array<Omit<Delivery,'requestId'>>=[]
  constructor(private readonly consume:(delivery:Delivery)=>void){}
  accepted(delivery:Delivery,waitForConsumption:boolean){
    if(!waitForConsumption){this.consume(delivery);return}
    const early=this.early.findIndex(item=>item.message===delivery.message&&item.mode===delivery.mode)
    if(early>=0){this.early.splice(early,1);this.consume(delivery)}else this.pending.push(delivery)
  }
  delivered(message:string,mode:Delivery['mode']){
    const index=this.pending.findIndex(item=>item.message===message&&item.mode===mode)
    if(index>=0)this.consume(this.pending.splice(index,1)[0])
    else if(this.early.length<32)this.early.push({message,mode})
  }
}
