// "A node has work to claim." The services that queue work for a node, a cloud
// tool call or a device file request, are built deep inside the Hub and never
// meet the node channel. This is their one in-process meeting point, as wsHub is
// for browser sockets. It carries a node id and nothing else, and reaches only
// this process. A node also polls on its own timer, so a signal is a shortcut
// and never the only notice: work is still found when a signal is missed.
type Listener=(nodeId:string)=>void
const listeners=new Set<Listener>()

/** Registers a listener. The returned function removes it. */
export function onNodeWork(listener:Listener){
  listeners.add(listener)
  return ()=>{listeners.delete(listener)}
}

/** Calls every listener for a node. Call it once the work has committed, because
 * a node that polls before the commit finds nothing. A listener that throws must
 * not keep the others from being called. */
export function signalNodeWork(nodeId:string){
  for(const listener of [...listeners])try{listener(nodeId)}catch{/* That node's next poll still finds the work. */}
}
