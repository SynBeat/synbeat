/** One command owner. Survives worker loss long enough to reap its own process group. */
import { spawn } from 'node:child_process'
import { Socket } from 'node:net'
import { createInterface } from 'node:readline'

async function main() {
  const control = new Socket({ fd: 3, readable: true, writable: true })
  const lines = createInterface({ input: control })
  let child: ReturnType<typeof spawn> | undefined
  let stopping = false, started = false, timedOut = false
  let timer: ReturnType<typeof setTimeout> | undefined, killTimer: ReturnType<typeof setTimeout> | undefined
  const signal = (name: NodeJS.Signals) => {
    if (child?.pid) try { process.kill(-child.pid, name) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error }
  }
  const stop = () => {
    if (stopping) return
    stopping = true
    signal('SIGTERM')
    killTimer = setTimeout(() => signal('SIGKILL'), 500)
    if (!started) { lines.close(); control.destroy() }
  }
  control.on('end', stop); control.on('error', stop)
  process.on('SIGTERM', stop); process.on('SIGINT', stop)
  process.stdout.on('error', stop); process.stderr.on('error', stop)
  for await (const line of lines) {
    if (started) { stop(); continue }
    if (stopping) break
    const input = JSON.parse(line) as { command: string; cwd: string; timeoutMs: number }
    if (typeof input.command !== 'string' || !input.command.trim() || input.command.length > 65536 || typeof input.cwd !== 'string' || !input.cwd.startsWith('/') || !Number.isSafeInteger(input.timeoutMs) || input.timeoutMs < 1 || input.timeoutMs > 300000) throw new Error('Invalid native command.')
    started = true
    // No model capability, preload, ambient credentials or shell startup files.
    child = spawn('/bin/bash', ['--noprofile', '--norc', '-c', input.command], {
      cwd: input.cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: `${process.execPath.slice(0, process.execPath.lastIndexOf('/'))}:${process.env.PATH||'/usr/bin:/bin:/usr/sbin:/sbin'}`, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, LANG: 'en_US.UTF-8', TERM: 'dumb', NO_COLOR: '1', PAGER: 'cat', GIT_PAGER: 'cat' },
    })
    child.stdout!.pipe(process.stdout, { end: false }); child.stderr!.pipe(process.stderr, { end: false })
    timer = setTimeout(() => { timedOut = true; stop() }, input.timeoutMs)
    void new Promise<{ code: number; signal: string | null }>((resolve, reject) => {
      child!.once('error', reject)
      child!.once('exit', () => signal('SIGKILL'))
      child!.once('close', (code, signal) => resolve({ code: code ?? 1, signal }))
    }).then(async result => {
      if (timer) clearTimeout(timer)
      if (killTimer) clearTimeout(killTimer)
      lines.close()
      if (!control.destroyed) await new Promise<void>(resolve => {
        control.end(JSON.stringify({ ...result, timedOut, stopped: stopping }) + '\n', resolve)
        control.once('error', () => resolve())
      })
      control.destroy()
    }).catch(() => { stop(); control.destroy(); process.exitCode = 1 })
  }
}
void main().catch(() => { process.exitCode = 1 })
