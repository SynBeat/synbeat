import { readFile, writeFile } from 'node:fs/promises'
import { sign } from 'node:crypto'
import { verifyEnvelope } from '../packages/desktop/src/releaseSignature.ts'

const path = 'dist/releases/desktop-preview.json'
const payload = await readFile(path, 'utf8')
if (process.argv[2] === '--verify') {
  const signed = JSON.parse(await readFile(process.argv[3], 'utf8'))
  verifyEnvelope(signed)
  if (signed.payload !== payload) throw Error('Signed manifest does not match rebuilt assets')
} else {
  const key = process.env.SYNBEAT_DESKTOP_SIGNING_KEY || await readFile(process.argv[2], 'utf8')
  const signature = sign(null, Buffer.from(payload), key).toString('base64')
  const envelope = { payload, signature }
  verifyEnvelope(envelope)
  await writeFile(path, JSON.stringify(envelope) + '\n')
}
