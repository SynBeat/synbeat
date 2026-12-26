import type { HubEventHead } from '@synbeat/core/postgres'

const MAX_BATCHES_PER_WAKE = 20

/** Per-organization publication and subscriber wake-ups.
 * A notification starts at most one publication at a time; later notifications
 * only mark the organization dirty. A publication loop drains pending batches
 * (bounded per wake) and wakes subscribers after each committed batch, so a
 * reader never sees a head that lags the rows it is told about.
 *
 * An organization is driven while at least one subscriber holds it. The phones,
 * browsers and desktops of several members each hold their own subscription, and
 * one of them leaving must not stop the others. */
export class HubEventPump {
  private readonly heads = new Map<string, HubEventHead>()
  /** Subscribers per organization. An organization is driven while the count is above zero. */
  private readonly subscribers = new Map<string, number>()
  private readonly waiters = new Map<string, Set<() => void>>()
  private readonly publishing = new Set<string>()
  private readonly dirty = new Set<string>()
  // Readers that push pages rather than poll. They run once the head below is current.
  private readonly published = new Set<(organizationId: string) => void>()
  constructor(private readonly publish: (organizationId: string) => Promise<HubEventHead>,
    private readonly failed: (organizationId: string, error: unknown) => void = () => {}) {}

  head(organizationId: string) { return this.heads.get(organizationId) }
  get organizations() { return [...this.subscribers.keys()] }

  /** Registers a listener told after a publication has made the head current.
   * A listener that reads the head inside it sees the publication it was told
   * about. The returned function removes it. */
  onPublished(listener: (organizationId: string) => void) {
    this.published.add(listener)
    return () => { this.published.delete(listener) }
  }

  /** Registers interest and catches up. The returned function removes it. */
  subscribe(organizationId: string) {
    this.subscribers.set(organizationId, (this.subscribers.get(organizationId) ?? 0) + 1)
    this.wake(organizationId)
    return () => {
      const left = (this.subscribers.get(organizationId) ?? 0) - 1
      // Other subscribers of this organization keep their waits and their publications.
      if (left > 0) { this.subscribers.set(organizationId, left); return }
      this.subscribers.delete(organizationId)
      for (const done of this.waiters.get(organizationId) ?? []) done()
      this.waiters.delete(organizationId)
      // The head is current only while a subscriber's publications refresh it.
      // Without one, a cursor poller must publish on its own instead of reading
      // against a head that stopped moving.
      this.heads.delete(organizationId)
    }
  }

  /** Resolves once the organization is published, the timeout passes or the signal aborts. */
  waitFor(organizationId: string, ms: number, signal?: AbortSignal) {
    return new Promise<void>(resolve => {
      let finished = false
      const waiters = this.waiters.get(organizationId) ?? new Set<() => void>()
      const finish = () => {
        if (finished) return
        finished = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', finish)
        waiters.delete(finish)
        if (!waiters.size) this.waiters.delete(organizationId)
        resolve()
      }
      this.waiters.set(organizationId, waiters)
      waiters.add(finish)
      const timer = setTimeout(finish, ms)
      signal?.addEventListener('abort', finish, { once: true })
      if (signal?.aborted) finish()
    })
  }

  /** A notification, a listener that just became ready, or the fallback timer. */
  wake(organizationId: string) {
    if (!this.subscribers.has(organizationId)) return
    if (this.publishing.has(organizationId)) { this.dirty.add(organizationId); return }
    void this.run(organizationId)
  }
  wakeAll() { for (const organizationId of this.subscribers.keys()) this.wake(organizationId) }

  private async run(organizationId: string) {
    this.publishing.add(organizationId)
    let exhausted = false
    try {
      for (let batches = 0; batches < MAX_BATCHES_PER_WAKE; batches++) {
        let head: HubEventHead
        try { head = await this.publish(organizationId) }
        catch (error) { this.failed(organizationId, error); return }
        // The last subscriber may have left while this publication was in flight.
        if (!this.subscribers.has(organizationId)) return
        this.heads.set(organizationId, head)
        // The head is recorded before anyone is told, so a reader told now reads
        // against the publication it was told about.
        for (const listener of [...this.published]) { try { listener(organizationId) } catch { /* One reader must not keep the others from being told. */ } }
        this.notify(organizationId)
        if (!head.pending) return
      }
      exhausted = true
    } finally {
      this.publishing.delete(organizationId)
      // Yield before continuing a backlog so other requests interleave.
      const again = exhausted || this.dirty.delete(organizationId)
      if (again) setImmediate(() => this.wake(organizationId))
    }
  }

  private notify(organizationId: string) {
    for (const done of [...this.waiters.get(organizationId) ?? []]) done()
  }
}
