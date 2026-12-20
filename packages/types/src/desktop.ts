/** Sandboxed Team renderer: no credentials, filesystem paths, or generic IPC. */
export interface TeamDesktopBridge {
  version: 1
  apiOrigin: 'synbeat://team'
  onExecutionStageChanged?(listener:()=>void):()=>void
  onNativeActivity?(listener:(agent:string,session:string,working?:boolean)=>void):()=>void
  onHubEvent(listener: (data: string) => void): () => void
}
