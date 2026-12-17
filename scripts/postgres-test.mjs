import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, writeFile, unlink } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const filters=process.argv.slice(2).filter(arg=>arg!=='--'),names=filters.filter(arg=>arg.startsWith('--name='))
if(names.length>1) throw new Error('Only one optional --name= test-name pattern is supported.')
const testNamePattern=names.length?names[0].slice(7):undefined
if(testNamePattern!==undefined) {if(!testNamePattern||testNamePattern.length>256) throw new Error('Invalid test name filter.');new RegExp(testNamePattern)}
const testFiles=filters.filter(arg=>!arg.startsWith('--name='))
if(testFiles.some(file=>!/^packages\/(?:[\w-]+\/)+postgres\.integration\.test\.ts$/.test(file))) throw new Error('Optional test filters must be repository PostgreSQL integration test paths.')
const require = createRequire(new URL('../packages/core/package.json', import.meta.url))
const reportRoot = path.join(root, 'test-results', 'postgres')
await mkdir(reportRoot, { recursive: true })
const runDir = await mkdtemp(path.join(reportRoot, 'run-'))
const report = { startedAt: new Date().toISOString(), mode: process.env.SYNBEAT_PG_TEST_ADMIN_URL ? 'external-local' : 'embedded', testFiles:testFiles.length?testFiles:'all', testNamePattern:testNamePattern??null, passed: false }
let activeChild, stopping, pgCtl, dataDir, startAttempted = false

function run(binary, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { cwd: root, windowsHide: true, stdio: 'inherit', timeout: 180_000, ...options })
    activeChild = child
    child.once('error', reject)
    child.once('close', (code, signal) => {
      if (activeChild === child) activeChild = undefined
      if (code === 0) resolve()
      else reject(new Error(`${path.basename(binary)} failed (${signal || code}).`))
    })
  })
}

async function stop() {
  if (!startAttempted) return
  if (!stopping) stopping = run(pgCtl, ['-D', dataDir, '-m', 'fast', '-w', '-t', '30', 'stop'], { timeout: 40_000 })
  await stopping
}

for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
  activeChild?.kill()
  void stop().catch(() => console.error('Could not stop the temporary PostgreSQL cluster; see', runDir))
    .finally(() => { process.exitCode = 130 })
})

try {
  let url = process.env.SYNBEAT_PG_TEST_ADMIN_URL
  if (!url) {
    if (process.getuid?.() === 0) throw new Error('Run as a normal user, or provide SYNBEAT_PG_TEST_ADMIN_URL for a disposable local PostgreSQL server.')
    // Use the pinned package's native binaries, with pg_ctl for orderly shutdown
    // and windowsHide on every child. No OS service or system account is created.
    const embeddedRequire = createRequire(require.resolve('embedded-postgres'))
    const platform = process.platform === 'win32' ? 'windows' : process.platform
    const entry = embeddedRequire.resolve(`@embedded-postgres/${platform}-${process.arch}`)
    const binaries = await import(pathToFileURL(entry).href)
    const nativePackage = path.resolve(path.dirname(entry), '..')
    // pnpm may disable dependency postinstall. Only hydrate this pinned binary
    // package's own library symlinks, as its documented install script does.
    const { hydrateSymlinks } = await import(pathToFileURL(path.join(nativePackage, 'scripts', 'hydrate-symlinks.js')).href)
    await hydrateSymlinks()
    pgCtl = binaries.pg_ctl
    dataDir = path.join(runDir, 'data')
    const server = createServer()
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
    const port = server.address().port
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    const password = randomBytes(32).toString('hex')
    const passwordFile = path.join(runDir, 'init-password')
    await writeFile(passwordFile, password, { mode: 0o600 })
    try {
      await run(binaries.initdb, ['-D', dataDir, '-U', 'postgres', '--auth=scram-sha-256', '--encoding=UTF8', '--locale=C', `--pwfile=${passwordFile}`])
    } finally { await unlink(passwordFile) }
    startAttempted = true
    await run(pgCtl, ['-D', dataDir, '-l', path.join(runDir, 'postgres.log'), '-o', `-h 127.0.0.1 -p ${port}`, '-w', '-t', '30', 'start'], { timeout: 40_000 })
    url = `postgresql://postgres:${password}@127.0.0.1:${port}/postgres`
  }
  const target = new URL(url)
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname)) throw new Error('Acceptance tests require a local disposable PostgreSQL server.')
  await run(process.execPath, [path.join(root, 'node_modules', 'vitest', 'vitest.mjs'), 'run', ...testFiles, ...(testNamePattern?['--testNamePattern',testNamePattern]:[]), '--config', 'vitest.postgres.config.ts',
    // A timed-out async test may still own database locks. Do not truncate its
    // schema for the next test and turn one failure into misleading deadlocks.
    '--bail=1', '--reporter=verbose', '--reporter=json', `--outputFile.json=${path.join(runDir, 'vitest.json')}`],
  // Allow a cold full-suite run on Windows to finish. Each test/hook retains
  // its independent short deadline; a stuck CLI child has its own timeout.
  { env: { ...process.env, SYNBEAT_PG_TEST_ADMIN_URL: url }, timeout: 1_200_000 })
  report.passed = true
} catch (error) {
  console.error(error instanceof Error ? error.message : 'PostgreSQL acceptance failed.')
  process.exitCode = 1
} finally {
  try { await stop() } catch {
    console.error('Temporary PostgreSQL shutdown failed; inspect', runDir)
    report.passed = false; process.exitCode = 1
  }
  report.finishedAt = new Date().toISOString()
  await writeFile(path.join(runDir, 'result.json'), JSON.stringify(report, null, 2) + '\n')
  console.log('PostgreSQL acceptance report:', path.join(runDir, 'result.json'))
}
