import { compactExecutorEvent } from '@synbeat/types'
import type { ExecutorCommand, ExecutorEvent } from '@synbeat/types'
import { createInterface } from 'node:readline'
import { RuntimeExecutor } from './runtime.js'

const MAX_LINE_BYTES = 4 * 1024 * 1024
const emit = (event: ExecutorEvent) => { process.stdout.write(`${JSON.stringify(compactExecutorEvent(event))}\n`) }
const executor = new RuntimeExecutor({ emit, localWorkspace: process.env.SYNBEAT_EXECUTOR_LOCAL_WORKSPACE,
  localModelCapability: process.env.SYNBEAT_EXECUTOR_MODEL_CAPABILITY,
  localSkills: process.env.SYNBEAT_EXECUTOR_LOCAL_SKILLS ? JSON.parse(process.env.SYNBEAT_EXECUTOR_LOCAL_SKILLS) : undefined })
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false })

let closing = false
function exitAfterFlush(code: number): void {
  closing = true
  lines.close()
  process.stdin.pause()
  const exit = () => process.exit(code)
  if (process.stdout.writableNeedDrain) process.stdout.once('drain', exit)
  else setImmediate(exit)
}

function fatal(error: unknown): void {
  if (closing) return
  closing = true
  const message = (error instanceof Error ? error.message : String(error)).slice(0, 2_000)
  emit({ type: 'fatal', code: 'executor_protocol_error', message })
  void executor.handle({ type: 'shutdown' }).catch(() => undefined).finally(() => exitAfterFlush(1))
}

lines.on('line', (line) => {
  if (closing) return
  if (Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) { fatal(new Error('Protocol line is too large.')); return }
  let command: ExecutorCommand
  try { command = JSON.parse(line) as ExecutorCommand } catch { fatal(new Error('Protocol line is not valid JSON.')); return }
  void executor.handle(command).then((shutdown) => { if (shutdown) exitAfterFlush(0) }).catch(fatal)
})

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => { if (!closing) { closing = true; void executor.handle({ type: 'shutdown' }).finally(() => exitAfterFlush(0)) } })
}
