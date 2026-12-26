export const HUB_EVENT_CHANNEL = 'synbeat_hub_events'

/** Structural subset of a pg PoolClient so this module stays free of driver types. */
export interface ListenerClient {
  query(sql: string): Promise<unknown>
  on(event: 'notification', listener: (message: { channel: string; payload?: string }) => void): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
  release(destroy?: boolean): unknown
}
export interface ListenerPool { connect(): Promise<ListenerClient> }

/** One dedicated connection per Hub process. PostgreSQL delivers notifications
 * only for transactions that commit after LISTEN, so every (re)connect finishes
 * LISTEN first and then lets consumers read the current state before any
 * notification can be expected. Payloads carry identifiers, never event bodies. */
export class PostgresEventListener {
  private client?: ListenerClient
  private readonly listeners = new Set<(payload: string) => void>()
  private readonly readyListeners = new Set<() => void>()
  private stopped = false
  private attempt = 0
  private timer: ReturnType<typeof setTimeout> | undefined
  constructor(private readonly pool: ListenerPool, private readonly channel = HUB_EVENT_CHANNEL,
    private readonly report: (stage: string) => void = stage => console.error('[postgres-listen] ' + stage + ' failed')) {}

  onNotify(listener: (payload: string) => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  /** Runs after LISTEN is in place on every connection; use it to catch up. */
  onReady(listener: () => void) { this.readyListeners.add(listener); return () => { this.readyListeners.delete(listener) } }
  get listening() { return Boolean(this.client) }

  async start() {
    if (this.stopped) throw new Error('PostgreSQL event listener is closed.')
    await this.connect()
  }
  private async connect() {
    if (this.stopped || this.client) return
    try {
      const client = await this.pool.connect()
      this.client = client
      client.on('notification', message => { if (message.channel === this.channel) for (const listener of this.listeners) listener(message.payload ?? '') })
      client.on('error', () => { this.release(); this.schedule() })
      await client.query('LISTEN ' + this.channel)
      this.attempt = 0
      for (const listener of this.readyListeners) listener()
    } catch (error) {
      this.release()
      if (this.stopped) return
      this.report('connect')
      this.schedule()
    }
  }
  private release() {
    const client = this.client
    this.client = undefined
    client?.release(true)
  }
  private schedule() {
    if (this.stopped) return
    clearTimeout(this.timer)
    const delay = Math.min(30_000, 500 * 2 ** Math.min(this.attempt++, 6))
    this.timer = setTimeout(() => { void this.connect() }, delay)
    this.timer.unref?.()
  }
  async close() {
    this.stopped = true
    clearTimeout(this.timer)
    const client = this.client
    this.client = undefined
    if (!client) return
    try { await client.query('UNLISTEN *') } catch { /* The connection is already unusable. */ }
    client.release(true)
  }
}
