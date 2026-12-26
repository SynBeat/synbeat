/** What the desktop app's event feed needs from the node channel of its session.
 * The app opens its feed and the node opens its channel in different places, so
 * they meet in one of these. */
export type HubEventsRide={
  /** True while the node channel can carry the feed. */
  carried():boolean
  /** Asks for pages after a cursor. Without a cursor the feed starts at what is committed now. */
  open(after:string|undefined):void
  /** Confirms that a page was handled. The Hub reads the next page only after this. */
  ack(cursor:string):void
  /** Ends the feed. */
  stop():void
  /** Listens for pages, for resets, and for carrying that starts or stops.
   * The returned function stops the listening. */
  listen(listener:HubEventsRideListener):()=>void
}
export type HubEventsRideListener={
  /** Carrying started or stopped. When it starts, open the feed; when it stops, read over HTTP. */
  state?(carried:boolean):void
  /** A page of events for this account, in order. Acknowledge it once it is handled. */
  page(page:unknown):void
  /** The Hub closed the feed, so open it again. `cursor` means the saved cursor is no longer valid and the feed has to start from what is committed now. */
  reset(reason:'cursor'|'stalled'):void
}
/** The node's side of the same connection. */
export type DesktopHubEventsPeer={
  /** The channel that can carry the feed, or nothing when there is none. */
  attach(transport:HubEventsTransport|undefined):void
  page(page:unknown):void
  reset(reason:'cursor'|'stalled'):void
}
export type HubEventsTransport={open(after:string|undefined):void;ack(cursor:string):void;stop():void}

export function createHubEventsRide(){
  const listeners=new Set<HubEventsRideListener>()
  let transport:HubEventsTransport|undefined
  // One listener that throws must not keep the others from being told.
  const tell=(tell:(listener:HubEventsRideListener)=>void)=>{for(const listener of [...listeners])try{tell(listener)}catch{/* That listener's failure is its own. */}}
  const peer:DesktopHubEventsPeer={
    attach(next){if(transport===next)return;transport=next;tell(listener=>listener.state?.(Boolean(next)))},
    page(page){tell(listener=>listener.page(page))},
    reset(reason){tell(listener=>listener.reset(reason))},
  }
  const ride:HubEventsRide={
    carried:()=>Boolean(transport),
    open(after){transport?.open(after)},
    ack(cursor){transport?.ack(cursor)},
    stop(){transport?.stop()},
    listen(listener){listeners.add(listener);return ()=>{listeners.delete(listener)}},
  }
  return {ride,peer}
}
