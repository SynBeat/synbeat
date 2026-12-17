import { decodeRunGrantCapability, toolEnvironmentBoundary, verifySignedRunGrant } from '@synbeat/security'
import { REMOTE_TOOL_MAX_CALL_BYTES } from '@synbeat/types'
import type { SignedRunGrant } from '@synbeat/types'
import { CloudToolWorker } from './cloudToolWorker.js'

// The initial signed grant pins the lifetime isolation boundary, never future Run authority.
let worker: CloudToolWorker | undefined
let boundary: string
const served = new Set<string>()
try {
  const grant = decodeRunGrantCapability(process.env.SYNBEAT_TOOL_GRANT || '')
  worker = new CloudToolWorker(grant, process.cwd())
  boundary = toolEnvironmentBoundary(grant.payload)
  served.add(grant.payload.runId)
  delete process.env.SYNBEAT_TOOL_GRANT
} catch { process.stderr.write('Invalid tools-only authorization.\n'); process.exit(1) }
let buffer = Buffer.alloc(0), busy = false, ended = false
let expiry: ReturnType<typeof setTimeout> | undefined
const retire = () => {
  if (ended) return
  ended = true; worker?.close(); process.stdin.destroy(); clearTimeout(expiry)
  process.exitCode = 1
}
const armExpiry = () => {
  clearTimeout(expiry)
  if (worker) expiry = setTimeout(retire, Math.max(1, worker.deadlineAt - Date.now()))
}
armExpiry()
process.once('SIGTERM', retire); process.once('SIGINT', retire)
process.stdin.once('end', retire); process.stdin.once('error', retire)
process.stdout.once('error', retire)
process.stdin.on('data', (chunk: Buffer) => {
  if (ended) return
  buffer = Buffer.concat([buffer, chunk])
  while (!ended) {
    const end = buffer.indexOf(10)
    if (end < 0) {
      if (buffer.length > REMOTE_TOOL_MAX_CALL_BYTES) retire()
      return
    }
    if (end > REMOTE_TOOL_MAX_CALL_BYTES) { retire(); return }
    const line = buffer.subarray(0, end).toString('utf8')
    buffer = buffer.subarray(end + 1)
    void handleFrame(line)
  }
})
let renewing = false
async function handleFrame(line: string) {
    let renewal = false
    try {
      const command = JSON.parse(line)
      renewal = command.type === 'renew'
      if (renewing || (busy && !renewal)) throw new Error('Unexpected concurrent tool request.')
      if (renewal) renewing = true
      else busy = true
      let result: unknown
      if (command.type === 'authorize') {
        const grant = command.grant as SignedRunGrant
        if (worker) { process.stderr.write('Replacement refused: active Run.\n'); throw new Error() }
        if (!verifySignedRunGrant(grant)) { process.stderr.write('Replacement refused: signature or lifetime.\n'); throw new Error() }
        if (toolEnvironmentBoundary(grant.payload) !== boundary) { process.stderr.write('Replacement refused: environment boundary.\n'); throw new Error() }
        if (served.has(grant.payload.runId) || served.size >= 4096) { process.stderr.write('Replacement refused: replay or budget.\n'); throw new Error() }
        worker = new CloudToolWorker(grant, process.cwd())
        served.add(grant.payload.runId); armExpiry()
        result = { type: 'authorized', digest: grant.payloadDigest }
      } else if (command.type === 'renew') {
        const grant = command.grant as SignedRunGrant
        if (!worker) { process.stderr.write('Renewal refused: no active Run.\n'); throw new Error() }
        worker.renew(grant)
        armExpiry()
        result = { type: 'renewed', digest: grant.payloadDigest }
      } else if (command.type === 'deauthorize') {
        if (!worker) throw new Error('No active Run.')
        await worker.close()
        worker = undefined; clearTimeout(expiry)
        result = { type: 'deauthorized' }
      } else {
        if (!worker) throw new Error('Environment has no active Run.')
        result = await worker.execute(command)
      }
      if (!ended) await new Promise<void>((resolve, reject) => process.stdout.write(JSON.stringify(result) + '\n', error => error ? reject(error) : resolve()))
      if ((result as { status?: string }).status === 'uncertain') retire()
    } catch { retire() }
    finally {
      if (renewal) renewing = false
      else busy = false
    }
}
