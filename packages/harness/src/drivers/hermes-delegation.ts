/** Pinned Hermes 0.19 ACP bridge: synchronous ownership and parent approval context. */
export const HERMES_DELEGATION = `
from contextvars import copy_context, ContextVar
import threading
import types
import uuid
from tools import delegate_tool as delegation
from tools import terminal_tool
from run_agent import AIAgent

# The host memory bridge is not Hermes's native memory tool. Deny both in children.
delegation.DELEGATE_BLOCKED_TOOLS = frozenset(set(delegation.DELEGATE_BLOCKED_TOOLS) | {"synbeat_memory", "synbeat_followup", "send_to_agent", "manage_team", "manage_schedule"})
# One shared claim table per parent conversation turn, carried into every child thread.
child_write_context = ContextVar("synbeat_child_writes", default=None)
def claim_child_write(tool, args):
    current = child_write_context.get()
    if not current or not current[0]:
        return None
    owner, state = current
    if tool not in ("write_file", "patch", "terminal"):
        return None
    key = None if tool == "terminal" or not args.get("path") else os.path.normcase(os.path.realpath(os.path.expanduser(args.get("path") or "")))
    if sys.platform == "darwin" and key:
        key = key.lower()
    with state["lock"]:
        conflict = state["command"] not in (None, owner)
        if key is None:
            conflict = conflict or any(value != owner for value in state["files"].values())
        else:
            conflict = conflict or state["files"].get(key, owner) != owner
        if conflict:
            return "SUBAGENT_WRITE_CONFLICT: another child owns this file or workspace command. Do not retry or bypass with a shell. Report the conflict to the parent for reread and merge after all children finish."
        if key is None:
            state["command"] = owner
        else:
            state["files"][key] = owner
    return None
sys.modules["synbeat_child_writes"] = types.SimpleNamespace(claim=claim_child_write)
native_conversation = AIAgent.run_conversation
def owned_conversation(self, *args, **kwargs):
    if getattr(self, "_delegate_depth", 0):
        return native_conversation(self, *args, **kwargs)
    token = child_write_context.set((None, {"lock": threading.Lock(), "files": {}, "command": None}))
    try:
        return native_conversation(self, *args, **kwargs)
    finally:
        child_write_context.reset(token)
AIAgent.run_conversation = owned_conversation
native_build_child = delegation._build_child_agent
def build_child(*args, **kwargs):
    context = copy_context()
    approval = terminal_tool._get_approval_callback()
    child = native_build_child(*args, **kwargs)
    native_run = child.run_conversation
    owner = uuid.uuid4().hex
    inherited = context.get(child_write_context)
    def run(*run_args, **run_kwargs):
        # Hermes moves children to daemon threads. ACP edit approval uses
        # ContextVars and terminal approval uses thread-local state: carry both.
        previous = terminal_tool._get_approval_callback()
        terminal_tool.set_approval_callback(approval)
        try:
            def owned_run():
                if not inherited:
                    raise RuntimeError("Child write ownership is missing")
                token = child_write_context.set((owner, inherited[1]))
                try:
                    return native_run(*run_args, **run_kwargs)
                finally:
                    child_write_context.reset(token)
            return context.copy().run(owned_run)
        finally:
            terminal_tool.set_approval_callback(previous)
    child.run_conversation = run
    return child
delegation._build_child_agent = build_child

def dispatch(self, args):
    if os.environ.get("SYNBEAT_SUBAGENTS_ENABLED") != "1" or getattr(self, "_delegate_depth", 0):
        return json.dumps({"error": "Delegation is only available to private parent agents"})
    tasks = args.get("tasks")
    if tasks is not None:
        if not isinstance(tasks, list) or not 1 <= len(tasks) <= 3:
            return json.dumps({"error": "Supply one to three tasks"})
        # Provider/model/role overrides are not exposed: inherit the parent.
        tasks = [{"goal": task.get("goal"), "context": task.get("context")} for task in tasks if isinstance(task, dict)]
        if not tasks:
            return json.dumps({"error": "No valid tasks"})
    # Native ACP does not own background completion delivery after prompt end.
    # Keep children joined to this turn so stop/close and approvals stay live.
    return delegation.delegate_task(goal=args.get("goal"), context=args.get("context"), tasks=tasks,
        max_iterations=getattr(self, "max_iterations", 250), role="leaf", background=False, parent_agent=self)
AIAgent._dispatch_delegate_task = dispatch
`
