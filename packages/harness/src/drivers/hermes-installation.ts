import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { HERMES_VERSION } from './hermes-features.js'

const exec = promisify(execFile)
const reasons = {
  incomplete_environment: '未配置完整的 Hermes Python 环境',
  python_unavailable: 'Hermes Python 无法启动或检查超时',
  version_mismatch: `需要 Hermes ${HERMES_VERSION}`,
  acp_missing: 'Hermes 缺少 ACP 依赖',
  anthropic_missing: 'Hermes 缺少 Anthropic 依赖',
  dependency_import_failed: 'Hermes 依赖无法导入',
} as const
export class HermesInstallationError extends Error {
  readonly code = 'hermes_runtime_unavailable'
  constructor(readonly reason: keyof typeof reasons) {
    super(`${reasons[reason]}。请运行 python3.11 scripts/setup-hermes.py --venv /opt/synbeat/hermes，并配置 SYNBEAT_HERMES_PYTHON。`)
    this.name = 'HermesInstallationError'
  }
}

// Return only fixed diagnostic identifiers. Import errors can contain paths or
// environment data; never forward Python stderr to task history or Hub logs.
export const HERMES_RUNTIME_PROBE = `import importlib, importlib.metadata
try:
    version = importlib.metadata.version("hermes-agent")
except importlib.metadata.PackageNotFoundError:
    version = None
if version != "${HERMES_VERSION}":
    print("version_mismatch")
else:
    for name in ("acp", "anthropic"):
        try:
            importlib.import_module(name)
        except ModuleNotFoundError as error:
            print(name + "_missing" if error.name == name else "dependency_import_failed")
            break
        except Exception:
            print("dependency_import_failed")
            break
    else:
        print("ready")
`

export async function checkHermesInstallation(command: string, env?: NodeJS.ProcessEnv, timeout = 5000) {
  let output: string
  try { output = (await exec(command, ['-I', '-c', HERMES_RUNTIME_PROBE], { env, timeout, windowsHide: true, maxBuffer: 65536 })).stdout.trim() }
  catch { throw new HermesInstallationError('python_unavailable') }
  if (output === 'ready') return
  throw new HermesInstallationError(Object.hasOwn(reasons, output) ? output as keyof typeof reasons : 'dependency_import_failed')
}
