// Keep this dependency graph free of Harnesses, model clients and profile databases.
import { createHash } from 'node:crypto'
import { spawn, type ChildProcess } from 'node:child_process'
import {join} from 'node:path'
import { CLOUD_COMMAND_MAX_SECONDS, memoryHasSecrets, parseRemoteToolCall, remoteToolCallJson, TOOL_INLINE_BYTES, type RemoteToolCall, type RemoteToolResult, type SignedRunGrant } from '@synbeat/types'
import { canonicalJson, encodeRunGrantCapability, isValidRunGrantRenewal, verifySignedRunGrant } from '@synbeat/security'
import { ExecutorEgressBridge } from './egressBridge.js'
import { CommandOutput } from './commandOutput.js'
import {executeMcpOperation,McpOperationError} from './mcpToolClient.js'
import { sandboxFileOperation, SandboxFileOperationError } from './sandboxFileWorker.js'

class ToolDenied extends Error {}
class ToolUncertain extends Error {}

/** Only instantiate inside an attested OS sandbox. Path checks alone are not isolation. */
export class CloudToolWorker {
  private readonly seen = new Set<string>()
  private busy = false
  private commandActive = false
  private retired = false
  private readonly abort = new AbortController()
  private egress?: { bridge: ExecutorEgressBridge; proxy: string }
  private _deadlineAt: number
  get deadlineAt(): number { return this._deadlineAt }
  constructor(private grant: SignedRunGrant, private readonly workspace: string, private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly skillRoot='/opt/synbeat/skills',private readonly inputRoot='/inputs') {
    if (!verifySignedRunGrant(grant, env) || !grant.payload.toolExecution || grant.payload.toolExecution.mcpOnly) throw new Error('A cloud tools-only RunGrant is required; device MCP grants cannot open a workspace worker.')
    this._deadlineAt = Math.min(Date.parse(grant.payload.expiresAt), Date.now() + grant.payload.limits.timeoutSeconds * 1000)
  }

  renew(next: SignedRunGrant): void {
    if (this.retired || (this.busy && !this.commandActive)) throw new Error('Tool worker is closed or busy.')
    if (Date.now() >= this._deadlineAt) throw new Error('Tool run already expired.')
    if (!verifySignedRunGrant(next, this.env) || !next.payload.toolExecution || next.payload.toolExecution.mcpOnly) {
      throw new Error('Renewal requires a valid tools-only RunGrant.')
    }
    if (!isValidRunGrantRenewal(this.grant.payload, next.payload)) {
      throw new Error('Renewal cannot change run identity, permissions or resource boundary.')
    }
    const nextDeadline = Math.min(Date.parse(next.payload.expiresAt), Date.now() + next.payload.limits.timeoutSeconds * 1000)
    if (!Number.isFinite(nextDeadline) || nextDeadline <= this._deadlineAt) {
      throw new Error('Renewal must advance the run deadline.')
    }
    this.grant = next
    this._deadlineAt = nextDeadline
    this.egress?.bridge.refresh(encodeRunGrantCapability(next), new Date(nextDeadline).toISOString())
  }

  async close(): Promise<void> {
    this.retired = true
    this.abort.abort()
    await this.egress?.bridge.close()
  }

  async execute(value: unknown): Promise<RemoteToolResult> {
    const call = parseRemoteToolCall(value), payload = this.grant.payload
    if (this.retired || this.busy) throw new Error('Tool worker is closed or busy.')
    if (canonicalJson(call.scope) !== canonicalJson(payload.toolExecution!.scope)
      || call.deadlineAt !== Date.parse(payload.expiresAt) || this.seen.has(call.id)) throw new Error('Tool scope changed or call was already dispatched.')
    if (this.seen.size >= 4096) throw new Error('Tool call budget exhausted.')
    this.seen.add(call.id)
    const base = { version: 1 as const, id: call.id, digest: createHash('sha256').update(remoteToolCallJson(call)).digest('hex') }
    const op = call.operation
    if (Date.now() >= this.deadlineAt) return { ...base, status: 'denied', error: 'Tool run expired; operation did not start.' }
    if (payload.workspace.access === 'read' && op.operation !== 'read') return { ...base, status: 'denied', error: 'This tool environment is read-only.' }
    if (op.operation === 'command' && op.scope !== 'workspace') return { ...base, status: 'denied', error: 'Cloud tools cannot execute on the Hub host or another computer.' }
    if (op.operation === 'read' && op.purpose === 'project_memory' && !payload.toolExecution!.projectMemory) return { ...base, status: 'denied', error: 'Project memory reading was not authorized.' }
    this.busy = true
    this.commandActive = op.operation === 'command'
    try {
      const result = op.operation === 'command' ? await this.command(call) :
        {output: op.operation === 'mcp' ? await this.mcp(call) : await this.file(call)}
      if (this.abort.signal.aborted || Date.now() >= this.deadlineAt) throw new ToolUncertain('Tool run ended; operation outcome may be unknown.')
      return { ...base, status: 'completed', ...result }
    } catch (error) {
      // File system errors may follow a partial write. Never describe those as a safe denial.
      const status = error instanceof ToolDenied || error instanceof McpOperationError && !error.dispatched || error instanceof SandboxFileOperationError && !error.mutationStarted || op.operation === 'read' ? 'denied' : 'uncertain'
      if (status === 'uncertain') this.close()
      return { ...base, status, error: (error instanceof Error ? error.message : 'Tool execution failed.').slice(0, 8192) || 'Tool execution failed.' }
    } finally { this.busy = false; this.commandActive = false }
  }

  private async file(call: RemoteToolCall): Promise<string> {
    const op = call.operation
    if (op.operation === 'command'||op.operation === 'mcp') throw new ToolDenied('Invalid file operation.')
    const team = op.path.startsWith('/team/') && this.grant.payload.toolExecution?.room ? this.grant.payload.teamWorkspace : undefined
    const inputPath=op.path.startsWith('/inputs/')?op.path.slice('/inputs/'.length):undefined
    if(op.path==='/inputs'||inputPath!==undefined&&(!this.grant.payload.workInputs||op.operation!=='read'))throw new ToolDenied('Work input snapshots are read-only and belong to the authorized task.')
    const skillPath=op.path.match(/^\/opt\/synbeat\/skills\/([a-f0-9]{64})\/(.+)$/)
    if(op.path.startsWith('/opt/synbeat/skills/')&&(!skillPath||op.operation!=='read'||!this.grant.payload.skills.some(s=>s.sha256===skillPath[1])))throw new ToolDenied('This skill path is not authorized for reading.')
    const skill=skillPath?{root:join(this.skillRoot,skillPath[1]),path:skillPath[2]}:undefined
    const result: {output?:string;base64?:string} = await sandboxFileOperation(inputPath!==undefined?this.inputRoot:skill?skill.root:team ? team.mountPath : this.workspace, inputPath!==undefined||Boolean(skill)||(team || this.grant.payload.workspace).access === 'read',
      // Preserve the Hub's inherited named-user ACL mask on newly created cloud
      // files. Native desktop workers retain their existing private 0600 mode.
      op.operation === 'read' ? { operation: 'read', path: inputPath??skill?.path??op.path } : op, 0o660).catch(error=>{
        if(op.operation==='read'&&op.purpose==='project_memory'&&error instanceof SandboxFileOperationError&&error.code==='ENOENT')return {base64:''}
        throw error
      })
    if (op.operation !== 'read') return result.output || 'Done.'
    const bytes = Buffer.from(result.base64!, 'base64')
    if (bytes.includes(0)) throw new ToolDenied('This tool channel supports text files only.')
    let content: string
    try { content = new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
    catch { throw new ToolDenied('This tool channel requires UTF-8 text.') }
    if (op.purpose === 'project_memory') {
      if (bytes.length > 128 * 1024 || memoryHasSecrets(content)) throw new ToolDenied('Project memory exceeds 128 KiB or contains suspected credentials.')
      return JSON.stringify({ version: 1, content, sha256: createHash('sha256').update(content).digest('hex') })
    }
    const lines = content.split('\n'), start = (op.offset || 1) - 1, end = Math.min(lines.length, start + (op.limit || 2000))
    const text = lines.slice(start, end).join('\n')
    return text.slice(0, 64000) + (text.length > 64000 || end < lines.length ? '\n[truncated; request a line range]' : '')
  }

  private async mcp(call:RemoteToolCall):Promise<string>{
    const op=call.operation
    if(op.operation!=='mcp')throw new ToolDenied('Invalid MCP operation.')
    const servers=this.grant.payload.mcps??[]
    if(op.action==='servers')return JSON.stringify({servers:servers.map(({id,name,version})=>({id,name,version}))})
    const server=servers.find(s=>s.id===op.serverId),origin=this.grant.payload.network.egress?.proxyOrigin
    if(!server||!origin)throw new ToolDenied('MCP server is not authorized for this run.')
    if(!this.egress){
      const bridge=new ExecutorEgressBridge(origin)
      try{const proxy=await bridge.start(false);if(this.retired||Date.now()>=this.deadlineAt)throw new Error('Expired');this.egress={bridge,proxy}}
      catch{await bridge.close();throw new ToolDenied('MCP gateway is unavailable; no tool call was dispatched.')}
    }
    this.egress.bridge.authorize(encodeRunGrantCapability(this.grant),new Date(this.deadlineAt).toISOString())
    try{return await executeMcpOperation(server,op,this.egress.proxy,AbortSignal.any([this.abort.signal,AbortSignal.timeout(Math.max(1,this.deadlineAt-Date.now()))]))}
    finally{this.egress.bridge.clear()}
  }

  private async command(call: RemoteToolCall): Promise<{output:string;timedOut?:true}> {
    const op = call.operation
    if (op.operation !== 'command' || process.platform !== 'linux') throw new ToolDenied('Cloud workspace commands require a Linux sandbox.')
    const env = { PATH: '/opt/synbeat/python/bin:/usr/local/bin:/usr/bin:/bin', HOME: '/tmp', TMPDIR: '/tmp', LANG: 'C.UTF-8' } as NodeJS.ProcessEnv
    const origin = this.grant.payload.network.egress?.proxyOrigin
    if (origin) {
      if (!this.egress) {
        const bridge = new ExecutorEgressBridge(origin)
        try {
          const proxy = await bridge.start(false)
          if (this.retired || Date.now() >= this.deadlineAt) throw new Error('Run ended.')
          this.egress = { bridge, proxy }
        } catch {
          await bridge.close()
          throw new ToolDenied('The cloud network gateway is unavailable; the command did not start.')
        }
      }
      this.egress.bridge.authorize(encodeRunGrantCapability(this.grant), new Date(this.deadlineAt).toISOString())
      for (const key of ['HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','http_proxy','https_proxy','all_proxy']) env[key] = this.egress.proxy
    }
    return new Promise<{output:string;timedOut?:true}>((resolve, reject) => {
      const started = Date.now(), output = new CommandOutput()
      let child: ChildProcess, ended = false, reason = '', suffix = '', timedOut = false
      const kill = () => {
        if (!child?.pid) return false
        try { return process.kill(-child.pid, 'SIGKILL') }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') reason ||= 'Process cleanup failed; effects may be unknown.'
          return false
        }
      }
      // A detached descendant may retain a writer after the shell exits.
      // Never infer successful cleanup solely from closing our end of a pipe.
      let drainTimer: ReturnType<typeof setTimeout> | undefined
      let exitCode: number | null = null, drainExpired = false
      const boundDrain = () => {
        if (ended || drainTimer) return
        drainTimer = setTimeout(() => {
          if (ended) return
          drainExpired = true
          reason ||= exitCode === null ? 'Command cleanup was not confirmed; effects may be unknown.'
            : `Shell exited with code ${exitCode}, but the output pipe did not close within 1 second. A descendant may still be running. Inspect state before retrying.`
          child.stdout?.destroy()
          child.stderr?.destroy()
          child.unref()
          finish()
        }, 1000)
      }
      const stop = (message: string) => { reason ||= message; kill(); boundDrain() }
      const abort = () => stop('Command cancelled; effects may be unknown.')
      // Renewal may extend authority, never the command's own time budget.
      const commandEnd = started + op.timeoutMs
      let timer: ReturnType<typeof setTimeout>
      const check = () => {
        const now = Date.now()
        if (now >= this.deadlineAt) stop('Tool grant expired; effects may be unknown.')
        else if (now >= commandEnd) { timedOut = kill(); boundDrain() }
        else timer = setTimeout(check, Math.min(commandEnd, this.deadlineAt) - now)
      }
      const finish = (error?: Error) => {
        if (ended) return
        ended = true; clearTimeout(timer); clearTimeout(drainTimer); this.abort.signal.removeEventListener('abort', abort)
        if (timedOut || reason || output.total > TOOL_INLINE_BYTES - 1024)
          console.error('[cloud-command]', { elapsedMs: Date.now() - started, timeoutMs: op.timeoutMs, bytes: output.total, timedOut, uncertain: !!reason || !!error, exitCode, drainExpired })
        if (reason || error) reject(new ToolUncertain(reason || 'Command process failed; effects may be unknown.'))
        else resolve({output:output.render(suffix), ...(timedOut ? {timedOut:true} : {})})
      }
      try {
        // Commands receive only the loopback proxy address, never the RunGrant.
        child = spawn('/bin/bash', ['--noprofile', '--norc', '-c', op.command], {
          cwd: this.workspace, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
          env,
        })
        check()
        const data = (chunk: Buffer) => output.append(chunk)
        child.stdout!.on('data', data); child.stderr!.on('data', data)
        child.once('error', error => finish(error))
        child.once('exit', code => {
          exitCode = code
          clearTimeout(timer)
          kill()
          boundDrain()
        })
        child.once('close', (code, signal) => {
          timedOut = timedOut && signal === 'SIGKILL' && !reason
          if (timedOut) {
            const advice = op.timeoutMs < CLOUD_COMMAND_MAX_SECONDS * 1000
              ? ` If still needed and safe after inspection, retry with a larger timeout (up to ${CLOUD_COMMAND_MAX_SECONDS} seconds).`
              : ' The maximum timeout was reached. Split remaining work into smaller steps.'
            suffix = '\n[Command timed out and was terminated. Partial effects may remain. Inspect state first. Do not automatically replay.' + advice + ']'
          }
          else if (signal) reason ||= 'Command was interrupted; effects may be unknown.'
          else if (code) suffix = `\n[exit code ${code}]`
          finish()
        })
        this.abort.signal.addEventListener('abort', abort, { once: true })
        if (this.abort.signal.aborted) abort()
      } catch { finish(new Error('Command could not be started.')) }
    }).finally(() => this.egress?.bridge.clear())
  }
}
