/** Sandboxed Team renderer: no credentials, filesystem paths, or generic IPC. */
export interface TeamDesktopBridge {
  version: 1
  apiOrigin: 'synbeat://team'
  onHubEvent(listener: (data: string) => void): () => void
}
