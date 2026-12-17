/** Native-only DSH tool. The existing outer Seatbelt grant is the filesystem/network boundary. */
import { spawn } from 'node:child_process'
import { realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Duplex } from 'node:stream'
import { nativeToolRequest } from './native-tool-client.js'

interface Execution { agent?: unknown; callId?: string; signal: AbortSignal }
interface Context {
  tools: { register(tool: unknown): void }
  approval: { request(request: { agent: unknown; toolName: string; callId?: string; reason: string; signal: AbortSignal }): Promise<string> }
}
export const name = 'synbeat-native-bash'
export const inject = ['tools', 'approval']
const LIMIT = 64000
export async function runNativeCommand(command: string, cwd: string, timeoutMs: number, signal: AbortSignal, host?:{executable:string;home:string}) {
  if(process.platform==='win32')return (await nativeToolRequest({operation:'sandbox-command',command,cwd,timeoutMs},signal)).output||'(no output)'
  signal.throwIfAborted()
  const child = spawn(host?.executable||process.execPath, [fileURLToPath(new URL('./dsh-command-supervisor.js', import.meta.url))], {
    cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
    env: { HOME: host?.home||process.env.HOME, TMPDIR: process.env.TMPDIR, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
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

export function apply(ctx: Context) {
  if (!process.env.SYNBEAT_EXECUTOR_LOCAL_WORKSPACE) throw new Error('Native bash requires a local execution grant.')
  ctx.tools.register({
    name: 'bash',
    description: 'Run a foreground bash command. Workspace sandbox commands need no approval in native permission modes. Request execution_scope="computer" with a justification for internet or files outside the sandbox. Full access uses the computer directly. Never automatically replay a command with unknown side effects. No background jobs. Default timeout 60 seconds, maximum 300 seconds.',
    parameters: {
      type: 'object', additionalProperties: false, required: ['command', 'description'],
      properties: { command: { type: 'string' }, description: { type: 'string' }, workdir: { type: 'string' }, timeoutMs: { type: 'integer', minimum: 1, maximum: 300000 },execution_scope:{type:'string',enum:['workspace','computer']},justification:{type:'string'} },
    },
    output: { schema: { type: 'string' }, render: (_args: unknown, value: string) => [{ type: 'text', text: value }] },
    presentCall: (args: { command: string; description: string; workdir?: string }) => ({ card: 'terminal', title: args.command, description: args.description, cwd: args.workdir }),
    async execute(args: { command: string; description: string; workdir?: string; timeoutMs?: number; run_in_background?: boolean;execution_scope?:string;justification?:string }, exec: Execution) {
      if (!args || typeof args.command !== 'string' || !args.command.trim() || args.command.length > 65536 || typeof args.description !== 'string' || !args.description.trim() || args.run_in_background !== undefined) throw new Error('Invalid foreground command.')
      const timeoutMs = args.timeoutMs ?? 60000
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300000) throw new Error('Command timeout must be 1–300000 milliseconds.')
      const workspace = await realpath(process.env.SYNBEAT_EXECUTOR_LOCAL_WORKSPACE!)
      const mode=process.env.SYNBEAT_NATIVE_TOOL_MODE
      if(mode){
        if(process.env.SYNBEAT_NATIVE_READ_ONLY==='true')throw new Error('This session is read-only.')
        if(mode==='full'||args.execution_scope==='computer')return (await nativeToolRequest({operation:'command',command:args.command,cwd:resolve(workspace,args.workdir||'.'),timeoutMs,justification:args.justification},exec.signal)).output||'Done.'
        const cwd=await realpath(resolve(workspace,args.workdir||'.'))
        const part=relative(workspace,cwd)
        if(isAbsolute(part)||part==='..'||part.startsWith('..'+sep))throw new Error('Outside working directories require execution_scope="computer".')
        const output=await runNativeCommand(args.command,cwd,timeoutMs,exec.signal)
        return output+(/Operation not permitted|Permission denied|Could not resolve|Network is unreachable/i.test(output)?'\nFor additional file or network access, submit a separate call with execution_scope="computer" and a justification.':'')
      }
      const cwd = await realpath(resolve(workspace, args.workdir ?? '.'))
      const part=relative(workspace,cwd)
      if (isAbsolute(part)||part==='..'||part.startsWith('..'+sep)) throw new Error('Command working directory must be inside the granted workspace.')
      if (!exec.agent) throw new Error('Command approval requires an active agent.')
      const outcome = await ctx.approval.request({ agent: exec.agent, toolName: 'bash', callId: exec.callId, reason: args.description, signal: exec.signal })
      if (outcome !== 'allowed-once') throw new Error(`Command approval ${outcome}; command did not run.`)
      return runNativeCommand(args.command, cwd, timeoutMs, exec.signal)
    },
  })
}
