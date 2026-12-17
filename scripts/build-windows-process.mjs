import { spawnSync } from 'node:child_process'
import { copyFile, mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

if (process.platform === 'win32') {
  const root = fileURLToPath(new URL('../packages/local-workspace/', import.meta.url))
  const output = join(root, 'dist/windows')
  await mkdir(output, { recursive: true })
  const compiler = join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET/Framework64/v4.0.30319/csc.exe')
  const result = spawnSync(compiler, ['/nologo', '/target:exe', '/optimize+', '/platform:anycpu', `/win32manifest:${join(root, 'native/windows/ProcessHost.manifest')}`, '/reference:System.Web.Extensions.dll', `/out:${join(output, 'SynBeatProcess.exe')}`, join(root, 'native/windows/ProcessHost.cs')], { encoding: 'utf8', windowsHide: true })
  if (result.status !== 0) throw new Error(`Windows process helper compilation failed. ${result.stdout || result.stderr || result.error}`)
  await copyFile(join(root, 'native/windows/ProcessHost.config'), join(output, 'SynBeatProcess.exe.config'))
  // Remove obsolete generated outputs so incremental packaging cannot ship the retired backend.
  for (const file of ['SynBeatSandbox.exe', 'SynBeatSandbox.exe.config']) await rm(join(output, file), { force: true })
}
