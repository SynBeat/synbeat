import { describe, expect, it } from 'vitest'
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRemoteToolSandbox, type RemoteToolEnvironment } from './remoteToolSandbox.js'

/** Opt-in OS acceptance. It uses only freshly generated fixtures and the real native helper. */
describe.skipIf(process.env.SYNBEAT_TEST_REMOTE_TOOL_SANDBOX !== '1' || !['win32', 'darwin'].includes(process.platform))('native standalone tool sandbox', () => {
  it('executes files and workspace commands without a model channel, then releases its workspace lease', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'ax-tool-native-')))
    const workspace = join(root, 'workspace'), stateRoot = join(root, 'state'), protectedRoot = join(root, 'protected')
    let environment: RemoteToolEnvironment | undefined
    try {
      await mkdir(workspace); await mkdir(protectedRoot)
      await writeFile(join(workspace,'AGENTS.md'),'- Native project convention')
      await writeFile(join(protectedRoot, 'private.txt'), 'PRIVATE FIXTURE')
      // Disposable runtime and files; Windows execution never grants project ACLs.
      const runtime = join(root, 'runtime'); await mkdir(runtime)
      const executable = join(runtime, process.platform === 'win32' ? 'node.exe' : 'node'), entrypoint = join(runtime, 'tool-worker.js')
      await cp(await realpath(process.execPath), executable)
      for (const file of ['tool-worker.js', 'sandboxFileWorker.js']) await cp(fileURLToPath(new URL('../../runtime-executor/dist/' + file, import.meta.url)), join(runtime, file))
      await writeFile(join(runtime, 'package.json'), '{"type":"module"}')
      const factory = createRemoteToolSandbox({ authorizeWindowsExecution:()=>{}, executable, entrypoint, runtimeRoots: [dirname(executable), dirname(entrypoint)], stateRoot, protectedRoots: [protectedRoot] })
      const scope = { organizationId: 'fixture-org', userId: 'fixture-user', agentId: 'fixture-agent', sessionId: 'fixture-chat', runId: 'fixture-run', nodeId: 'fixture-node', nodeEpoch: 'fixture-epoch', consentId: 'fixture-consent', workspaceRef: 'fixture-workspace' }
      const controller = new AbortController()
      let request = { run: { version: 1 as const, scope, deadlineAt: Date.now() + 120_000, readOnly: false }, workspace, signal: controller.signal, approve: async () => false }
      environment = await factory(request)
      const signal = new AbortController().signal
      await environment.execute({ operation: 'write', path: 'report.txt', content: 'native fixture' }, signal)
      expect(await environment.execute({ operation: 'read', path: 'report.txt' }, signal)).toEqual({ output: 'native fixture' })
      expect(JSON.parse((await environment.execute({operation:'read',path:'AGENTS.md',purpose:'project_memory'},signal)).output).content).toBe('- Native project convention')
      const commandResult=await environment.execute({ operation: 'command', scope: 'workspace', command: process.platform === 'win32' ? "[IO.File]::WriteAllText('command.txt','command-fixture')" : 'printf command-fixture > command.txt', timeoutMs: process.platform === 'win32' ? 30000 : 5000 }, signal)
      expect(commandResult.output).toContain('[exit code: 0]')
      expect((await readFile(join(workspace, 'command.txt'), 'utf8')).trim()).toBe('command-fixture')
      await expect(environment.execute({ operation: 'write', path: join(protectedRoot, 'private.txt'), content: 'bad' }, signal)).rejects.toThrow('approved')
      expect(await readFile(join(protectedRoot, 'private.txt'), 'utf8')).toBe('PRIVATE FIXTURE')
      await environment.release(); controller.abort()
      request = { ...request, signal: new AbortController().signal, run: { ...request.run, scope: { ...scope, runId: 'reused-run' } } }
      environment = await factory.reuse!(request)
      if (!environment) throw new Error('Native environment was not retained')
      expect(await environment.execute({ operation: 'read', path: 'report.txt' }, signal)).toEqual({ output: 'native fixture' })
      if(process.platform==='win32'){
        const pending=environment.execute({operation:'command',scope:'workspace',command:"[IO.File]::WriteAllText('command-started.txt','started'); Start-Sleep -Seconds 30",timeoutMs:60000},signal)
        void pending.catch(()=>undefined)
        const deadline=Date.now()+15000
        while(!await readFile(join(workspace,'command-started.txt'),'utf8').then(()=>true,()=>false)){
          if(Date.now()>deadline)throw new Error('Command did not start')
          await new Promise(resolve=>setTimeout(resolve,50))
        }
        await environment.close();environment=undefined
        await expect(pending).rejects.toThrow()
        environment=await factory({...request,run:{...request.run,scope:{...scope,runId:'after-interruption'}}})
        expect((await environment.execute({operation:'command',scope:'workspace',command:'dir -Name',timeoutMs:15000},signal)).output).toContain('report.txt')
      }
      await environment.close(); environment = undefined
      environment = await factory({ ...request, run: { ...request.run, scope: { ...scope, runId: 'readonly-run' }, readOnly: true } })
      expect(JSON.parse((await environment.execute({operation:'read',path:'AGENTS.md',purpose:'project_memory'},signal)).output).content).toBe('- Native project convention')
      expect(await environment.execute({ operation: 'read', path: 'report.txt' }, signal)).toEqual({ output: 'native fixture' })
      await expect(environment.execute({ operation: 'write', path: 'report.txt', content: 'bad' }, signal)).rejects.toThrow('read-only')
    } finally { await environment?.close(); await rm(root, { recursive: true, force: true, maxRetries: 3 }) }
  }, 120_000)
})
