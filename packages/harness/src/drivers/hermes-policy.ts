import { HERMES_DELEGATION } from './hermes-delegation.js'

/** Native Hermes plugin hook: constrain dispatch without replacing its agent loop. */
export const HERMES_POLICY_REVISION = '10'
export const HERMES_POLICY_PLUGIN = `import json
import os

READ_TOOLS = {"read_file", "search_files", "synbeat_memory", "synbeat_mcp", "synbeat_followup", "send_to_agent", "manage_team", "manage_schedule"}
EDIT_TOOLS = {"write_file", "patch"}

def policy(tool_name, args=None, **kwargs):
    try:
        conflict = None
        if tool_name in EDIT_TOOLS or tool_name == "terminal":
            from synbeat_child_writes import claim
            conflict = claim(tool_name, args or {})
        if conflict:
            return {"action": "block", "message": conflict}
        mode = os.environ.get("SYNBEAT_PERMISSION_MODE", "default")
        if tool_name == "delegate_task" and os.environ.get("SYNBEAT_SUBAGENTS_ENABLED") == "1":
            return None
        if tool_name in READ_TOOLS:
            return None
        if tool_name in EDIT_TOOLS:
            if mode in ("explore", "dont_ask"):
                return {"action": "block", "message": "SynBeat read-only mode blocks file edits"}
            # Native ACP edit proposals carry the full diff to SynBeat approval.
            return None
        if tool_name == "terminal":
            if mode in ("explore", "dont_ask"):
                return {"action": "block", "message": "SynBeat read-only mode blocks terminal execution"}
            if mode == "bypass":
                return None
            return {"action": "approve", "message": "SynBeat terminal approval: " + json.dumps(args or {}, ensure_ascii=False), "rule_key": "synbeat-terminal"}
        return {"action": "block", "message": "SynBeat: tool is not certified for this Hermes adapter: " + str(tool_name)}
    except Exception:
        return {"action": "block", "message": "SynBeat policy failed closed"}

def register(ctx):
    ctx.register_hook("pre_tool_call", policy)
    if os.environ.get("SYNBEAT_NATIVE_MCP") == "1":
        def mcp(args, **kwargs):
            import httpx
            import hashlib
            # Pinned Hermes 0.19 passes session_id to handlers and binds the
            # model call ID in the dispatch context, not in handler kwargs.
            from tools.approval import _approval_tool_call_id, _approval_turn_id
            call_id = kwargs.get("tool_call_id") or _approval_tool_call_id.get()
            if not call_id:
                raise ValueError("MCP requires a stable tool call ID")
            call_id = hashlib.sha256(json.dumps([kwargs.get("session_id"), _approval_turn_id.get(), call_id]).encode()).hexdigest()
            with httpx.Client(timeout=610) as client:
                response = client.post("https://model.synbeat.invalid/native-tools", headers={"Authorization": "Bearer " + os.environ["SYNBEAT_EXECUTOR_MODEL_CAPABILITY"]}, json={"operation":"mcp","callId":call_id,"input":dict(args, operation="mcp")})
            response.raise_for_status()
            return response.text
        ctx.register_tool(name="synbeat_mcp", toolset="synbeat_mcp", schema=json.loads(__SYNBEAT_MCP_SCHEMA__), handler=mcp)

    if os.environ.get("SYNBEAT_FOLLOWUP_SOCKET") or os.environ.get("SYNBEAT_EXECUTOR_MODEL_SOCKET"):
        def room_handler(name):
            def execute(args, **kwargs):
                import httpx
                import uuid
                call_id = str(kwargs.get("tool_call_id") or uuid.uuid4())
                if os.environ.get("SYNBEAT_FOLLOWUP_SOCKET"):
                    with httpx.Client(transport=httpx.HTTPTransport(uds=os.environ["SYNBEAT_FOLLOWUP_SOCKET"]), timeout=15) as client:
                        response = client.post("http://synbeat-room/", headers={"Authorization": os.environ["SYNBEAT_FOLLOWUP_TOKEN"]}, json={"tool":name,"callId":call_id,"input":args})
                else:
                    with httpx.Client(timeout=15) as client:
                        response = client.post("https://model.synbeat.invalid/native-tools", headers={"Authorization":"Bearer " + os.environ["SYNBEAT_EXECUTOR_MODEL_CAPABILITY"]}, json={"operation":"schedule","callId":call_id,"input":args})
                response.raise_for_status()
                return response.text
            return execute
        for schema in json.loads(__SYNBEAT_ROOM_SCHEMAS__):
            if not os.environ.get("SYNBEAT_FOLLOWUP_SOCKET") and schema["name"] != "manage_schedule":
                continue
            ctx.register_tool(name=schema["name"], toolset=schema["name"], schema=schema, handler=room_handler(schema["name"]))
    if os.environ.get("SYNBEAT_FOLLOWUP_SOCKET") or os.environ.get("SYNBEAT_EXECUTOR_MODEL_SOCKET"):
        def followup(args, **kwargs):
            import httpx
            import uuid
            socket = os.environ.get("SYNBEAT_FOLLOWUP_SOCKET")
            call_id = str(kwargs.get("tool_call_id") or uuid.uuid4())
            if socket:
                with httpx.Client(transport=httpx.HTTPTransport(uds=socket), timeout=15) as client:
                    response = client.post("http://synbeat-followup/", headers={"Authorization": os.environ["SYNBEAT_FOLLOWUP_TOKEN"]}, json={"callId":call_id,"input":args})
            else:
                with httpx.Client(timeout=15) as client:
                    response = client.post("https://model.synbeat.invalid/native-tools", headers={"Authorization":"Bearer " + os.environ["SYNBEAT_EXECUTOR_MODEL_CAPABILITY"]}, json={"operation":"followup","callId":call_id,"input":args})
            response.raise_for_status()
            return response.text
        ctx.register_tool(name="synbeat_followup", toolset="synbeat_followup", schema=json.loads(__SYNBEAT_FOLLOWUP_SCHEMA__), handler=followup)
    if os.environ.get("SYNBEAT_EXECUTOR_MODEL_SOCKET"):
        def memory(args, **kwargs):
            import httpx
            with httpx.Client() as client:
                response = client.post("https://model.synbeat.invalid/native-tools", headers={"Authorization": "Bearer " + os.environ["SYNBEAT_EXECUTOR_MODEL_CAPABILITY"]}, json={"operation": "memory", "input": args})
                response.raise_for_status()
                return response.text
        ctx.register_tool(name="synbeat_memory", toolset="synbeat_memory", schema=json.loads(__SYNBEAT_MEMORY_SCHEMA__), handler=memory)
`

export const HERMES_ACP_EVENTS = `# Hermes 0.19.0 passes JSON argument strings to a callback that expects dicts.
# Normalize only this ACP rendering boundary; the native execution loop is unchanged.
import json
import acp_adapter.tools as tools
native_start = tools.build_tool_start
def tool_start(tool_call_id, tool_name, arguments, **kwargs):
    event = native_start(tool_call_id, tool_name, arguments, **kwargs)
    event.title = tool_name
    event.raw_input = arguments
    return event
tools.build_tool_start = tool_start
import acp_adapter.events as events
native_step_factory = events.make_step_cb
def step_factory(*args, **kwargs):
    native_step = native_step_factory(*args, **kwargs)
    def step(count, previous=None):
        normalized = []
        for item in previous or []:
            if isinstance(item, dict) and isinstance(item.get("arguments"), str):
                item = dict(item)
                try:
                    item["arguments"] = json.loads(item["arguments"])
                except (ValueError, TypeError):
                    item["arguments"] = {}
            normalized.append(item)
        return native_step(count, normalized)
    return step
events.make_step_cb = step_factory
# Hermes 0.19.0's ACP server turns failed run_conversation dicts (e.g. HTTP 403/429)
# into plain assistant text with stop_reason='end_turn'. Propagate terminal turn
# failures as JSON-RPC errors so SynBeat never publishes a failed turn as completed.
import os as _synbeat_os
import threading as _synbeat_threading
from acp.exceptions import RequestError as _SynBeatRequestError
from run_agent import AIAgent as _SynBeatAIAgent
from acp_adapter.server import HermesACPAgent as _SynBeatHermesACPAgent
_synbeat_turn_lock = _synbeat_threading.Lock()
_synbeat_turn_outcomes = {}
_synbeat_native_run_conversation = _SynBeatAIAgent.run_conversation
def _synbeat_run_conversation(self, *args, **kwargs):
    sid = kwargs.get("task_id") or _synbeat_os.environ.get("HERMES_SESSION_ID")
    try:
        outcome = _synbeat_native_run_conversation(self, *args, **kwargs)
    except Exception as exc:
        if sid:
            with _synbeat_turn_lock:
                _synbeat_turn_outcomes[sid] = {"failed": True, "completed": False, "error": str(exc)}
        raise
    if sid and isinstance(outcome, dict):
        with _synbeat_turn_lock:
            _synbeat_turn_outcomes[sid] = outcome
    return outcome
_SynBeatAIAgent.run_conversation = _synbeat_run_conversation
_synbeat_native_prompt = _SynBeatHermesACPAgent.prompt
async def _synbeat_acp_prompt(self, prompt, session_id, **kwargs):
    with _synbeat_turn_lock:
        _synbeat_turn_outcomes.pop(session_id, None)
    resp = await _synbeat_native_prompt(self, prompt=prompt, session_id=session_id, **kwargs)
    with _synbeat_turn_lock:
        outcome = _synbeat_turn_outcomes.pop(session_id, None)
    if getattr(resp, "stop_reason", None) != "cancelled" and isinstance(outcome, dict):
        if outcome.get("failed") is True or outcome.get("completed") is False or (outcome.get("error") and outcome.get("completed") is not True):
            message = str(outcome.get("error") or outcome.get("final_response") or "Hermes turn failed").strip()[:400]
            # Hermes 0.19.0 folds an output-cap stop into that fixed sentence. When
            # SynBeat's beta pool set the budget, name it instead of pointing at a
            # limit the requester cannot raise.
            if "truncated due to output length limit" in message and _synbeat_os.environ.get("SYNBEAT_OUTPUT_TRUNCATED_MESSAGE"):
                message = _synbeat_os.environ["SYNBEAT_OUTPUT_TRUNCATED_MESSAGE"]
            raise _SynBeatRequestError(-32603, message or "Hermes turn failed")
    return resp
_SynBeatHermesACPAgent.prompt = _synbeat_acp_prompt`

/** Verify the installed version and policy in the actual ACP process before accepting input. */
export const HERMES_BOOTSTRAP = `import importlib.metadata
import sys
import os
socket_path = os.environ.get("SYNBEAT_EXECUTOR_MODEL_SOCKET")
if socket_path:
    import httpx
    class BrokerTransport(httpx.HTTPTransport):
        def handle_request(self, request):
            original = request.url
            request.url = original.copy_with(scheme="http")
            try: return super().handle_request(request)
            finally: request.url = original
    class AsyncBrokerTransport(httpx.AsyncHTTPTransport):
        async def handle_async_request(self, request):
            original = request.url
            request.url = original.copy_with(scheme="http")
            try: return await super().handle_async_request(request)
            finally: request.url = original
    native_client, native_async_client = httpx.Client.__init__, httpx.AsyncClient.__init__
    def init_client(self, *args, **kwargs):
        kwargs["mounts"] = {**kwargs.get("mounts", {}), "https://model.synbeat.invalid": BrokerTransport(uds=socket_path)}
        kwargs["trust_env"] = False
        native_client(self, *args, **kwargs)
    def init_async_client(self, *args, **kwargs):
        kwargs["mounts"] = {**kwargs.get("mounts", {}), "https://model.synbeat.invalid": AsyncBrokerTransport(uds=socket_path)}
        kwargs["trust_env"] = False
        native_async_client(self, *args, **kwargs)
    httpx.Client.__init__, httpx.AsyncClient.__init__ = init_client, init_async_client
assert importlib.metadata.version("hermes-agent") == "0.19.0", "Uncertified Hermes version"
import hermes_bootstrap
hermes_bootstrap.harden_import_path()
from hermes_cli.config import load_config
load_config()
from hermes_cli.plugins import discover_plugins, invoke_hook, get_plugin_manager
discover_plugins()
checks = invoke_hook("pre_tool_call", tool_name="__synbeat_probe__", args={})
assert any(isinstance(x, dict) and x.get("action") == "block" and x.get("message", "").startswith("SynBeat:") for x in checks), "SynBeat policy plugin did not load: " + repr([p for p in get_plugin_manager().list_plugins() if "synbeat" in p.get("name", "")])
# ACP's pinned aggregate is a static tool-name list, not registry toolsets.
# Advertise the certified tools and the host memory bridge, never a second store.
from toolsets import TOOLSETS
TOOLSETS["hermes-acp"]["tools"] = ["terminal", "read_file", "write_file", "patch", "search_files"] + (["synbeat_memory"] if socket_path else []) + (["synbeat_mcp"] if socket_path and os.environ.get("SYNBEAT_NATIVE_MCP") == "1" else []) + (["synbeat_followup"] if socket_path or os.environ.get("SYNBEAT_FOLLOWUP_SOCKET") else []) + (["send_to_agent", "manage_team", "manage_schedule"] if os.environ.get("SYNBEAT_FOLLOWUP_SOCKET") else ["manage_schedule"] if socket_path else []) + (["delegate_task"] if os.environ.get("SYNBEAT_SUBAGENTS_ENABLED") == "1" else [])
${HERMES_ACP_EVENTS}
${HERMES_DELEGATION}
from acp_adapter.entry import main
sys.argv = ["hermes-acp"]
main()
`
