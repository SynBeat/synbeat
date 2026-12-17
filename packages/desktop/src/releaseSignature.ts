import { createPublicKey, verify, type KeyObject } from 'node:crypto'

// Public verification key only. Forks must replace it before distributing clients.
export const releaseKey = createPublicKey(`-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAH9RBVY29fKI2iM5G2ssKvsHF4GymDzyefCeI4uK9u88=
-----END PUBLIC KEY-----`)

export function verifyEnvelope(value: unknown, key: KeyObject = releaseKey): unknown {
  const envelope = value as { payload: string; signature: string }
  if (typeof envelope?.payload !== 'string' || typeof envelope.signature !== 'string'
      || !/^[A-Za-z0-9+/]{86}==$/.test(envelope.signature)
      || !verify(null, Buffer.from(envelope.payload), key, Buffer.from(envelope.signature, 'base64'))) {
    throw Error('Invalid desktop release signature')
  }
  return JSON.parse(envelope.payload)
}
