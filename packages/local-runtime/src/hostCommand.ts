/** Owner-side command execution after explicit local authorization. */
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname } from 'node:path'
import type { Duplex } from 'node:stream'
import { runWindowsCommand } from '@synbeat/local-workspace'
const LIMIT=64000
export async function runHostCommand(command: string, cwd: string, timeoutMs: number, signal: AbortSignal, host?:{executable:string;home:string}) {
  if(process.platform==='win32')return runWindowsCommand(command,cwd,timeoutMs,signal,host?.executable?dirname(host.executable):undefined)
  signal.throwIfAborted()
  const child = spawn(host?.executable||process.execPath, [fileURLToPath(new URL('./hostCommandSupervisor.js', import.meta.url))], {
    cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
    env: { HOME: host?.home||process.env.HOME, TMPDIR: process.env.TMPDIR, PATH: process.env.PATH||'/usr/bin:/bin:/usr/sbin:/sbin' },
  })
  const control = child.stdio[3] as Duplex
  let output = Buffer.alloc(0), truncated = false, receipt = ''
  const collect = (chunk: Buffer) => {
    const merged = Buffer.concat([output, chunk]); truncated ||= merged.length > LIMIT
    output = merged.subarray(Math.max(0, merged.length - LIMIT))
  }
  child.stdout!.on('data', collect); child.stderr!.on('data', collect)
  control.on('data', chunk => { receipt += String(chunk) })
  control.on('error', () => undefined)
  const stop = () => { if (!control.destroyed) control.end('stop\n') }
  signal.addEventListener('abort', stop, { once: true })
  control.write(JSON.stringify({ command, cwd, timeoutMs }) + '\n')
  if (signal.aborted) stop()
  try {
    await new Promise<void>((resolve, reject) => { child.once('error', reject); child.once('close', () => resolve()) })
    signal.throwIfAborted()
    if (!receipt.trim()) throw new Error('Command supervisor ended without a completion receipt.')
    const result = JSON.parse(receipt) as { code: number; signal: string | null; timedOut: boolean }
    return `${truncated ? '[output truncated to last 64000 bytes]\n' : ''}${output.toString('utf8') || '(no output)'}\n[exit code: ${result.code}]${result.timedOut ? `\n[timed out after ${timeoutMs}ms]` : ''}${result.signal ? `\n[killed by signal: ${result.signal}]` : ''}`
  } finally { signal.removeEventListener('abort', stop); control.destroy() }
}
