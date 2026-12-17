import type { RelayDispatcher, RelayDispatchResult } from '@synbeat/types'
import { describe, expect, it } from 'vitest'
import { getRelayDispatcher, setRelayDispatcher } from './relay-dispatcher.js'
import { PiIsolatedDriver } from './drivers/pi-isolated.js'

const fakeDispatcher: RelayDispatcher = {
  dispatch: async (): Promise<RelayDispatchResult> => ({ ok: false, error: 'unused' }),
}

describe('relay dispatcher singleton', () => {
  it('is null unless explicitly installed — no lazy default can leak send_to_agent', () => {
    setRelayDispatcher(null)
    expect(getRelayDispatcher()).toBeNull()
  })

  it('is picked up by the no-argument PiIsolatedDriver the builtin registry constructs', () => {
    setRelayDispatcher(fakeDispatcher)
    try {
      const driver = new PiIsolatedDriver()
      expect((driver as unknown as { relay?: { dispatcher: RelayDispatcher } }).relay?.dispatcher).toBe(fakeDispatcher)
    } finally {
      setRelayDispatcher(null)
    }
  })

  it('keeps an explicitly configured relay ahead of the singleton', () => {
    setRelayDispatcher(fakeDispatcher)
    try {
      const explicit: RelayDispatcher = { dispatch: async () => ({ ok: false, error: 'explicit' }) }
      const driver = new PiIsolatedDriver({ relay: { dispatcher: explicit } })
      expect((driver as unknown as { relay?: { dispatcher: RelayDispatcher } }).relay?.dispatcher).toBe(explicit)
    } finally {
      setRelayDispatcher(null)
    }
  })
})
