import { afterEach, describe, expect, it, vi } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HERMES_RUNTIME_PROBE, HermesInstallationError, checkHermesInstallation } from './hermes-installation.js'
import { hubHermesPython } from './hermes-remote.js'

const roots: string[] = []
afterEach(() => { vi.unstubAllEnvs(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
describe('Hermes installation preflight', () => {
  it.each(['ready','version_mismatch','acp_missing','anthropic_missing','dependency_import_failed'])('checks actual imports and reports %s', reason => {
    const result = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-I', '-c', `
import importlib, importlib.metadata
reason = ${JSON.stringify(reason)}
importlib.metadata.version = lambda name: '0.18.0' if reason == 'version_mismatch' else '0.19.0'
def load(name):
    if reason == name + '_missing':
        raise ModuleNotFoundError('private path and secret must not appear', name=name)
    if reason == 'dependency_import_failed':
        raise RuntimeError('private path and secret must not appear')
    return object()
importlib.import_module = load
${HERMES_RUNTIME_PROBE}`], {encoding:'utf8'})
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout.trim()).toBe(reason)
    expect(result.stderr).toBe('')
  })
  it('does not advertise a venv that has ACP but lacks Anthropic', () => {
    const root = mkdtempSync(join(tmpdir(),'hermes-discovery-')); roots.push(root)
    const python = join(root, process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')
    const site = join(root, process.platform === 'win32' ? 'Lib/site-packages' : 'lib/python3.11/site-packages')
    mkdirSync(join(python,'..'),{recursive:true});writeFileSync(python,'');chmodSync(python,0o755)
    mkdirSync(join(site,'hermes_agent-0.19.0.dist-info'),{recursive:true});writeFileSync(join(site,'hermes_agent-0.19.0.dist-info/METADATA'),'')
    mkdirSync(join(site,'acp'),{recursive:true});writeFileSync(join(site,'acp/__init__.py'),'')
    vi.stubEnv('SYNBEAT_HERMES_PYTHON',python)
    expect(hubHermesPython()).toBeUndefined()
    mkdirSync(join(site,'anthropic'));writeFileSync(join(site,'anthropic/__init__.py'),'')
    expect(hubHermesPython()).toBe(python)
  })
  it('returns an actionable safe error when Python cannot launch', async () => {
    await expect(checkHermesInstallation('/missing/private-token/python')).rejects.toMatchObject({
      code:'hermes_runtime_unavailable',reason:'python_unavailable',message:expect.stringContaining('scripts/setup-hermes.py'),
    })
    expect(new HermesInstallationError('anthropic_missing').message).toContain('Anthropic')
  })
})
