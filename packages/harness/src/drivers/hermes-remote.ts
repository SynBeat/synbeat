import { accessSync, constants, existsSync, readdirSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import {
  remoteCommandPolicy, AGENT_MEMORY_DESCRIPTION, FOLLOWUP_TOOL_DESCRIPTION, FOLLOWUP_TOOL_PARAMETERS,
  ROOM_MANAGEMENT_DESCRIPTION, ROOM_MANAGEMENT_PARAMETERS, ROOM_RELAY_DESCRIPTION, ROOM_RELAY_PARAMETERS,
  SCHEDULE_TOOL_DESCRIPTION, SCHEDULE_TOOL_PARAMETERS,
  type RelayDispatcher, type RuntimeFollowupExecutor, type RuntimeMemoryExecutor,
} from '@synbeat/types'
import type { RemoteToolExecutor } from '../remote-tool-client.js'
import { InMemoryApprovalService } from '../approval-service.js'
import { memoryParameters } from './dsh-native-memory.js'
import { HermesInstallationError } from './hermes-installation.js'
import { HermesAcpDriver, HERMES_VERSION, prepareHermesClient } from './hermes-acp.js'
import { HERMES_ACP_EVENTS } from './hermes-policy.js'
import { remoteToolSchemas } from './remote-tool-schemas.js'
import { remoteAcpToolClient, type RemoteAcpToolScope } from './remote-acp-tool-bridge.js'

// Capability discovery runs on the HTTP path. Inspect the configured venv
// without launching Python; the ACP process checks its actual version on startup.
export function hubHermesPython(): string | undefined {
  const python = process.env.SYNBEAT_HERMES_PYTHON?.trim()
  if (!python || !isAbsolute(python)) return
  try {
    accessSync(python, constants.X_OK)
    if (!statSync(python).isFile()) return
    const root = dirname(dirname(python))
    const lib = join(root, 'lib')
    const candidates = process.platform === 'win32' ? [join(root, 'Lib', 'site-packages')] :
      readdirSync(lib).filter(name=>/^python3\.\d+$/.test(name)).map(name=>join(lib,name,'site-packages'))
    if (candidates.some(site=>existsSync(join(site,`hermes_agent-${HERMES_VERSION}.dist-info`,'METADATA')) &&
      existsSync(join(site,'acp','__init__.py')) && existsSync(join(site,'anthropic','__init__.py')))) return python
  } catch { /* The operator can install the venv and retry. */ }
  return undefined
}

function toolSchemas(scope: RemoteAcpToolScope, followup?: RuntimeFollowupExecutor) {
  const schemas = Object.entries(remoteToolSchemas(scope.remoteDevice)).map(([name, schema]) => ({
    name, description:schema.description, parameters:{type:'object',required:schema.required,properties:schema.properties,additionalProperties:false},
  }))
  return [...schemas, {name:'memory',description:AGENT_MEMORY_DESCRIPTION,parameters:memoryParameters},
    ...(followup ? [{name:'manage_followup',description:FOLLOWUP_TOOL_DESCRIPTION,parameters:FOLLOWUP_TOOL_PARAMETERS}] : []),
    ...(scope.roomTools || scope.schedule ? [{name:'manage_schedule',description:SCHEDULE_TOOL_DESCRIPTION,parameters:SCHEDULE_TOOL_PARAMETERS}] : []),
    ...(scope.roomTools ? [{name:'send_to_agent',description:ROOM_RELAY_DESCRIPTION,parameters:ROOM_RELAY_PARAMETERS},
      {name:'manage_team',description:ROOM_MANAGEMENT_DESCRIPTION,parameters:ROOM_MANAGEMENT_PARAMETERS}] : [])]
}

// This plugin only exposes the current worker's broker-backed tools. The worker
// has no native file/terminal tools, fallback model keys or external MCP config.
const plugin = (device = false) => `import hashlib, json, os
import httpx
schemas = json.loads(os.environ["SYNBEAT_TOOL_SCHEMAS"])
names = {"synbeat_" + schema["name"] for schema in schemas}

def policy(tool_name, **kwargs):
    if tool_name not in names:
        return {"action":"block", "message":"SynBeat: unavailable Hub tool"}

def handler(tool):
    def dispatch(args, **kwargs):
        from tools.approval import _approval_tool_call_id, _approval_turn_id
        call_id = kwargs.get("tool_call_id") or _approval_tool_call_id.get()
        if not call_id:
            raise ValueError("Missing Hermes tool call ID")
        identity = [kwargs.get("session_id"), _approval_turn_id.get(), call_id]
        scoped_id = hashlib.sha256(json.dumps(identity).encode()).hexdigest()
        with httpx.Client(timeout=${remoteCommandPolicy(device).maximum + 60} if tool == "bash" else 610, trust_env=False) as client:
            response = client.post(os.environ["SYNBEAT_ACP_TOOL_URL"], headers={"Authorization":os.environ["SYNBEAT_ACP_TOOL_TOKEN"]},
                json={"tool":tool,"callId":scoped_id,"args":args})
        if not response.is_success:
            return json.dumps({"synbeat_tool_error":True, "error":response.text, "guidance":"Do not repeat this call unchanged. Correct the parameters or explain the blocker."})
        return response.text
    return dispatch

def register(ctx):
    ctx.register_hook("pre_tool_call", policy)
    for schema in schemas:
        tool = schema["name"]
        name = "synbeat_" + tool
        ctx.register_tool(name=name, toolset=name, schema=dict(schema, name=name), handler=handler(tool))
`

const bootstrap = `import importlib.metadata, json, os, sys
assert importlib.metadata.version("hermes-agent") == "${HERMES_VERSION}"
import hermes_bootstrap
hermes_bootstrap.harden_import_path()
from hermes_cli.config import load_config
load_config()
from hermes_cli.plugins import discover_plugins, invoke_hook
discover_plugins()
denials = invoke_hook("pre_tool_call", tool_name="terminal", args={})
assert any(isinstance(d, dict) and d.get("message") == "SynBeat: unavailable Hub tool" for d in denials)
from toolsets import TOOLSETS
names = ["synbeat_" + schema["name"] for schema in json.loads(os.environ["SYNBEAT_TOOL_SCHEMAS"])]
TOOLSETS["hermes-acp"] = {"tools":names, "includes":[]}
${HERMES_ACP_EVENTS}
from acp_adapter.server import HermesACPAgent
HermesACPAgent._handle_slash_command = lambda *args, **kwargs: None
from acp_adapter.entry import main
sys.argv = ["hermes-acp"]
main()
`

export function createHermesRemoteDriver(scope: RemoteAcpToolScope, execute: RemoteToolExecutor, memory: RuntimeMemoryExecutor, followup?: RuntimeFollowupExecutor, relay?: RelayDispatcher) {
  return new HermesAcpDriver(remoteAcpToolClient(scope,execute,memory,followup,async (options, bridge) => {
    const command = hubHermesPython()
    if (!command) throw new HermesInstallationError('incomplete_environment')
    const home = join(scope.workspace,'hermes')
    return prepareHermesClient({...options,command,args:['-I','-B','-c',bootstrap],cwd:scope.workspace,
      env:{ PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,HOME:home,USERPROFILE:home,HERMES_HOME:home,
        TMP:scope.workspace,TEMP:scope.workspace,TMPDIR:scope.workspace,PYTHONIOENCODING:'utf-8',PYTHONUTF8:'1',
        HERMES_CONFIG:join(home,'config.yaml'),XDG_CONFIG_HOME:join(home,'config'),XDG_DATA_HOME:join(home,'data'),XDG_CACHE_HOME:join(home,'cache'),
        HERMES_MANAGED_DIR:join(home,'managed'),HERMES_ENABLE_PROJECT_PLUGINS:'0',
        SYNBEAT_HERMES_CONFIG_JSON:options.env.SYNBEAT_HERMES_CONFIG_JSON,SYNBEAT_MODEL_TOKEN:options.env.SYNBEAT_MODEL_TOKEN,
        SYNBEAT_TOOL_SCHEMAS:JSON.stringify(toolSchemas(scope,followup)),...bridge}},plugin(scope.remoteDevice))
  },'loopback'),new InMemoryApprovalService(),relay)
}
