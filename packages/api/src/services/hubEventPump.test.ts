import { describe, expect, it, vi } from 'vitest'
import { HubEventPump } from './hubEventPump'

const settle = () => new Promise<void>(resolve => setTimeout(resolve, 20))

describe('hub event pump', () => {
  it('drains every pending batch of one notification before the head is current', async () => {
    let pending = 3
    const publish = vi.fn(async () => ({ cursor: String(pending), pending: --pending > 0 }))
    const pump = new HubEventPump(publish)
    const woken = pump.waitFor('org', 5000)
    pump.subscribe('org')
    await woken
    await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(3))
    expect(pump.head('org')).toEqual({ cursor: '1', pending: false })
  })

  it('coalesces notifications that arrive while a publication is in flight', async () => {
    let release!: () => void
    const publish = vi.fn(() => new Promise<{ cursor: string; pending: boolean }>(resolve => { release = () => resolve({ cursor: '1', pending: false }) }))
    const pump = new HubEventPump(publish)
    pump.subscribe('org')
    expect(publish).toHaveBeenCalledTimes(1)
    pump.wake('org'); pump.wake('org')
    expect(publish).toHaveBeenCalledTimes(1)
    release()
    await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(2))
    await settle()
    expect(publish).toHaveBeenCalledTimes(2)
  })

  it('publishes only for subscribed organizations and resolves waiters on unsubscribe', async () => {
    const publish = vi.fn(async () => ({ cursor: '1', pending: false }))
    const pump = new HubEventPump(publish)
    pump.wake('nobody')
    await settle()
    expect(publish).not.toHaveBeenCalled()
    const unsubscribe = pump.subscribe('org')
    const woken = pump.waitFor('org', 5000)
    await woken
    const waiting = pump.waitFor('org', 5000)
    unsubscribe()
    await waiting
    pump.wake('org')
    await settle()
    expect(publish).toHaveBeenCalledTimes(1)
  })

  it('keeps driving an organization while another device still subscribes to it', async () => {
    let published = 0
    const publish = vi.fn(async () => ({ cursor: String(++published), pending: false }))
    const pump = new HubEventPump(publish)
    const closePhone = pump.subscribe('org')
    const closeDesktop = pump.subscribe('org')
    await settle()
    const before = publish.mock.calls.length
    // The phone goes to the background and its stream closes.
    closePhone()
    expect(pump.organizations).toEqual(['org'])
    // A committed row still reaches the desktop through the notification, not a timer.
    const woken = pump.waitFor('org', 5000)
    pump.wake('org')
    await woken
    expect(publish.mock.calls.length).toBe(before + 1)
    expect(pump.head('org')?.cursor).toBe(String(published))
    expect(pump.organizations).toEqual(['org'])
    closeDesktop()
    expect(pump.organizations).toEqual([])
  })

  it('drops the cached head with the last subscriber so a cursor poller publishes on its own', async () => {
    const publish = vi.fn(async () => ({ cursor: '1', pending: false }))
    const pump = new HubEventPump(publish)
    const close = pump.subscribe('org')
    await settle()
    expect(pump.head('org')).toEqual({ cursor: '1', pending: false })
    close()
    // A head left behind would bound every later poll to a position that no longer moves.
    expect(pump.head('org')).toBeUndefined()
  })

  it('does not leave a head behind when the last subscriber leaves during a publication', async () => {
    let release!: () => void
    const publish = vi.fn(() => new Promise<{ cursor: string; pending: boolean }>(resolve => { release = () => resolve({ cursor: '1', pending: false }) }))
    const pump = new HubEventPump(publish)
    const close = pump.subscribe('org')
    expect(publish).toHaveBeenCalledTimes(1)
    close()
    release()
    await settle()
    expect(pump.head('org')).toBeUndefined()
    expect(pump.organizations).toEqual([])
  })

  it('tells a published reader only once the head it announces is the one the reader sees', async () => {
    let published = 0
    const pump = new HubEventPump(async () => ({ cursor: String(++published), pending: false }))
    const seen: (string | undefined)[] = []
    pump.onPublished(organizationId => { seen.push(pump.head(organizationId)?.cursor) })
    pump.subscribe('org')
    pump.wake('org')
    await settle()
    // The reader was told once per publication, and each time the head was already the new one.
    expect(published).toBeGreaterThan(0)
    expect(seen.length).toBe(published)
    expect(seen).toEqual(Array.from({ length: published }, (_, index) => String(index + 1)))
    // A reader that throws does not stop the pump.
    const stop = pump.onPublished(() => { throw new Error('reader failed') })
    const before = seen.length
    pump.wake('org')
    await settle()
    expect(seen.length).toBeGreaterThan(before)
    stop()
  })

  it('stops a failing publication and resumes on the next notification', async () => {
    const publish = vi.fn().mockRejectedValueOnce(new Error('connection lost')).mockResolvedValue({ cursor: '1', pending: false })
    const failed = vi.fn()
    const pump = new HubEventPump(publish, failed)
    pump.subscribe('org')
    await vi.waitFor(() => expect(failed).toHaveBeenCalledWith('org', expect.any(Error)))
    pump.wake('org')
    await vi.waitFor(() => expect(pump.head('org')).toEqual({ cursor: '1', pending: false }))
  })

  it('resolves a wait when the reader aborts', async () => {
    const pump = new HubEventPump(async () => ({ cursor: '0', pending: false }))
    const abort = new AbortController()
    const waiting = pump.waitFor('org', 60_000, abort.signal)
    abort.abort()
    await waiting
  })
})
