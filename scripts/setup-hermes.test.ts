import { expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'

function findSupportedPython(): string | undefined {
  const candidates = process.platform === 'win32'
    ? ['python3.13', 'python3.12', 'python3.11', 'python', 'python3']
    : ['python3.13', 'python3.12', 'python3.11', 'python3', 'python']
  for (const bin of candidates) {
    const probe = spawnSync(bin, ['-I', '-B', '-c', 'import sys; sys.exit(0 if (3,11) <= sys.version_info[:2] <= (3,13) else 1)'], { encoding: 'utf8' })
    if (probe.status === 0) return bin
  }
  return undefined
}

const supportedPython = findSupportedPython()

it('installs both protocol extras in an isolated venv and validates them; refuses an unrelated directory', (ctx) => {
  if (!supportedPython) { ctx.skip(); return }
  const result = spawnSync(supportedPython, ['-I', '-B', '-c', `
import importlib.util, pathlib, sys, tempfile
from unittest.mock import patch, MagicMock
spec=importlib.util.spec_from_file_location('setup_hermes',sys.argv[1]);module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)
with tempfile.TemporaryDirectory() as temp:
    root=pathlib.Path(temp)/'hermes runtime'
    with patch.object(sys,'argv',['setup-hermes.py','--venv',str(root)]), patch.object(module.venv,'EnvBuilder') as builder, patch.object(module,'has_pip',return_value=True), patch.object(module.subprocess,'run') as run:
        module.main()
        builder.assert_called_once_with(with_pip=True)
        builder.return_value.create.assert_called_once_with(root)
        calls=[c.args[0] for c in run.call_args_list]
        assert all(str(root) in c[0] for c in calls)
        assert calls[1][1:]==['-I','-m','pip','install','hermes-agent[acp,anthropic]==0.19.0']
        assert calls[2][1:]==['-I','-m','pip','check']
        assert 'import acp, anthropic' in calls[3][-1]
    uv_root=pathlib.Path(temp)/'uv-hermes'
    uv_root.mkdir();(uv_root/'pyvenv.cfg').write_text('home = /usr/bin')
    with patch.object(sys,'argv',['setup-hermes.py','--venv',str(uv_root)]), patch.object(module.shutil,'which',return_value='/usr/bin/uv'), patch.object(module,'has_pip',return_value=False), patch.object(module.subprocess,'run') as run:
        module.main()
        calls=[c.args[0] for c in run.call_args_list]
        assert calls[1][0]=='/usr/bin/uv' and calls[1][1:4]==['pip','install','--python'] and calls[1][-1]=='hermes-agent[acp,anthropic]==0.19.0'
        assert calls[2][0]=='/usr/bin/uv' and calls[2][1:4]==['pip','check','--python']
    root.mkdir();(root/'unrelated.txt').write_text('preserve me')
    with patch.object(sys,'argv',['setup-hermes.py','--venv',str(root)]), patch.object(module.subprocess,'run') as run:
        try: module.main();raise AssertionError('must reject unrelated directory')
        except SystemExit as error: assert error.code==2
        run.assert_not_called()
        assert (root/'unrelated.txt').read_text()=='preserve me'
`, resolve('scripts/setup-hermes.py')], { encoding: 'utf8' })
  expect(result.status, result.stderr).toBe(0)
})
