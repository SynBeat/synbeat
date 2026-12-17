import { afterEach, describe, expect, it } from 'vitest'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { ensurePrivateDirectory, windowsProcessHelper } from './privateStorage.js'
import { launchWindowsProcess, type WindowsProcessConfig } from './windowsProcess.js'

const roots: string[] = [], owned: Awaited<ReturnType<typeof launchWindowsProcess>>[] = [], helpers: ChildProcessWithoutNullStreams[] = []
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
async function until(check: () => Promise<boolean>, timeout = 10_000) {
  const deadline = Date.now() + timeout
  while (!await check()) { if (Date.now() >= deadline) throw new Error('Windows process acceptance timed out.'); await pause(25) }
}
const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false; throw error } }
afterEach(async () => {
  await Promise.allSettled(owned.splice(0).map(child => child.stop()))
  for (const child of helpers.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) { const exit = new Promise(resolve => child.once('close', resolve)); child.kill(); await exit }
  }
  for (const root of roots.splice(0)) {
    const part = relative(await realpath(tmpdir()), resolve(root))
    if (!part || part.startsWith('..') || !part.startsWith('synbeat-job-test-')) throw new Error('Unexpected acceptance cleanup path.')
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})
async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'synbeat-job-test-'))); roots.push(root); ensurePrivateDirectory(root)
  const runtime = join(root, 'runtime'), workspace = join(root, '工作 空间')
  await mkdir(runtime); await mkdir(workspace)
  const executable = join(runtime, 'node.exe'), program = join(runtime, 'tree.cjs')
  await cp(process.execPath, executable)
  await writeFile(program, `
    const fs = require('node:fs'), path = require('node:path'), { spawn } = require('node:child_process');
    const role = process.argv[2], root = process.argv[3], mode = process.argv[4];
    fs.appendFileSync(path.join(root, 'pids'), process.pid + '\\n');
    process.on('uncaughtException', error => { fs.appendFileSync(path.join(root, 'errors'), String(error)); process.exit(1); });
    if (role !== 'grandchild') spawn(process.execPath, [...process.execArgv, __filename, role === 'root' ? 'child' : 'grandchild', root, mode], { detached: true, stdio: 'inherit' }).on('error', error => { fs.appendFileSync(path.join(root, 'errors'), String(error)); }).unref();
    setInterval(() => {
      fs.appendFileSync(path.join(root, role + '.heartbeat'), 'x');
      if (role === 'root' && mode === 'root-exit' && fs.existsSync(path.join(root, 'grandchild.heartbeat'))) process.exit(0);
    }, 25);
  `)
  const systemRoot = process.env.SystemRoot || 'C:\\Windows'
  const config: WindowsProcessConfig = {
    executable, args: [program, 'root', workspace, 'wait'], cwd: workspace,
    env: { SystemRoot: systemRoot, WINDIR: systemRoot, SystemDrive: systemRoot.slice(0, 2),
      PATH: runtime + ';' + systemRoot + '\\System32', ComSpec: systemRoot + '\\System32\\cmd.exe', PATHEXT: '.COM;.EXE;.BAT;.CMD',
      HOME: workspace, USERPROFILE: workspace, APPDATA: workspace, LOCALAPPDATA: workspace, TEMP: workspace, TMP: workspace }, timeoutMs: 15_000,
  }
  const started = async () => {
    try { await until(async () => await readFile(join(workspace, 'grandchild.heartbeat'), 'utf8').then(value => !!value, () => false)) }
    catch (error) { throw new Error(String(error) + ' ' + await readFile(join(workspace, 'errors'), 'utf8').catch(() => '(no fixture error)')) }
    const pids = (await readFile(join(workspace, 'pids'), 'utf8')).trim().split('\n').map(Number)
    expect(pids).toHaveLength(3); expect(pids.every(pid => Number.isSafeInteger(pid) && pid > 0)).toBe(true)
    return pids
  }
  const stopped = async (pids: number[]) => {
    await until(async () => pids.every(pid => !alive(pid)))
    const file = join(workspace, 'grandchild.heartbeat'), before = await readFile(file, 'utf8')
    await pause(100); expect(await readFile(file, 'utf8')).toBe(before)
  }
  return { root, runtime, workspace, config, started, stopped }
}
async function launch(config: WindowsProcessConfig, mode: 'command' = 'command', signal?: AbortSignal) {
  const child = await launchWindowsProcess(config, mode, { signal, startupTimeoutMs: 10_000, stopTimeoutMs: 10_000 })
  owned.push(child); child.stdout.resume(); child.stderr.resume(); return child
}
describe.runIf(process.platform === 'win32')('real Windows Job ownership', () => {
  it('stops detached descendants', async () => {
    const f = await fixture()
    const child = await launch(f.config)
    const pids = await f.started()
    await child.stop(); expect(await child.wait).toMatchObject({ reason: 'cancelled', treeStopped: true })
    await f.stopped(pids)
  }, 20_000)
  it('stops descendants when the desktop aborts the run', async () => {
    const f = await fixture(), abort = new AbortController()
    const child = await launch(f.config, 'command', abort.signal), pids = await f.started()
    abort.abort(); expect(await child.wait).toMatchObject({ reason: 'cancelled', treeStopped: true }); await f.stopped(pids)
  }, 20_000)
  it('stops even when a child never reads its input pipe', async () => {
    const f = await fixture(), child = await launch(f.config), pids = await f.started()
    await new Promise<void>((resolve, reject) => child.stdin.write(Buffer.alloc(256 * 1024, 'x'), error => error ? reject(error) : resolve()))
    await child.stop(); expect(await child.wait).toMatchObject({ reason: 'cancelled', treeStopped: true }); await f.stopped(pids)
  }, 20_000)
  it('reaps descendants when the app-server root exits normally', async () => {
    const f = await fixture(); f.config.args[f.config.args.length - 1] = 'root-exit'
    const child = await launch(f.config), pids = await f.started()
    expect(await child.wait).toMatchObject({ exitCode: 0, treeStopped: true }); await f.stopped(pids)
  }, 20_000)
  it('enforces the task deadline for the whole tree', async () => {
    const f = await fixture(), child = await launch({ ...f.config, timeoutMs: 5000 }), pids = await f.started()
    expect(await child.wait).toMatchObject({ reason: 'timeout', treeStopped: true }); await f.stopped(pids)
  }, 20_000)
  it.each(['owner', 'broker'])('stops descendants after %s crash', async crashed => {
    const f = await fixture(), configPath = join(f.root, 'config.json'), events = join(f.root, 'events'), brokerPidPath = join(f.root, 'broker-pid')
    await writeFile(configPath, JSON.stringify(f.config))
    let helper: ChildProcessWithoutNullStreams
    if (crashed === 'owner') {
      const owner = join(f.root, 'owner.cjs')
      await writeFile(owner, `
        const fs = require('node:fs');
        const child = require('node:child_process').spawn(process.argv[2], ['command'], { windowsHide: true, stdio: ['pipe','pipe','pipe'] });
        fs.writeFileSync(process.argv[5], String(child.pid));
        child.stdin.write(fs.readFileSync(process.argv[3], 'utf8') + '\\n');
        child.stdin.write(JSON.stringify({type:'input',data:Buffer.alloc(256*1024,'x').toString('base64')}) + '\\n');
        child.stdout.on('data', bytes => fs.appendFileSync(process.argv[4], bytes)); child.stderr.resume();
      `)
      helper = spawn(process.execPath, [owner, windowsProcessHelper(), configPath, events, brokerPidPath], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    } else {
      helper = spawn(windowsProcessHelper(), ['command'], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
      helper.stdin.write(JSON.stringify(f.config) + '\n')
    }
    helpers.push(helper); helper.stdout.resume(); helper.stderr.resume()
    const pids = await f.started(), exit = new Promise(resolve => helper.once('close', resolve))
    helper.kill(); await exit; await f.stopped(pids)
    if (crashed === 'owner') {
      const brokerPid = Number(await readFile(brokerPidPath, 'utf8'))
      expect(Number.isSafeInteger(brokerPid) && brokerPid > 0).toBe(true)
      // Observe the broker created by this fixture; never terminate a saved PID.
      await until(async () => !alive(brokerPid))
    }
  }, 20_000)
  it('rejects a failed executable launch', async () => {
    const f = await fixture()
    await expect(launch({ ...f.config, executable: join(f.runtime, 'missing.exe') })).rejects.toThrow('Invalid trusted executable')
  }, 20_000)
})
