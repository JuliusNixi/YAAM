"""PreToolUse hook of every chat CLI: the model's own file access, checked before it happens.

Each provider CLI calls this script before a tool runs, with the tool call as
JSON on stdin. The script finds the files the call names (engine.shell_access
for shell commands), checks them with the chat's rules (engine.file_access)
and answers in the CLI's format: nothing to let the call go on, under the
permission mode the user selected; a denial with its reason otherwise. Codex
system MCP rewrites require an explicit allow result; its native policy still
applies after the rewrite. Other ordinary calls receive no approval override.

The host writes the chat's scope to a launch file; the user's later decisions
are read from the chat's access.json at every call.
"""
import json
import os
from pathlib import Path
import shlex
import sys

if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

PROVIDERS = ("claude", "openai", "grok", "qwen", "antigravity")
TIMEOUT_SECONDS = 30
REQUEST_TOOL = "request_file_access (YAAM_conversation_isolation_sys)"
_COMMAND_KEYS = ("command", "cmd", "commandline", "command_line", "script")
_CWD_KEYS = ("cwd", "workdir", "working_dir", "working_directory", "workingdirectory", "directory", "dir")
_WRITE_WORDS = ("write", "create", "save", "new", "mkdir", "touch")
_MODIFY_WORDS = ("edit", "replace", "update", "insert", "append", "patch", "notebook", "modify", "change")
_DELETE_WORDS = ("delete", "remove", "unlink", "trash")
_MOVE_WORDS = ("move", "rename")
# Tools that read nothing from disk, or check their own arguments on the host.
_NO_FILES = {"todowrite", "task", "agent", "webfetch", "websearch", "web_search", "web_fetch", "askuserquestion",
             "exitplanmode", "enterplanmode", "killshell", "bashoutput", "taskoutput", "taskstop", "skill",
             "slashcommand", "listmcpresourcestool", "readmcpresourcetool", "toolsearch", "write_stdin",
             "update_plan", "todo_write", "save_memory", "ask_user_question", "search_tool",
             "read_url_content", "browser_subagent", "command_status", "send_command_input",
             "notify_user", "task_boundary", "sleep"}
# Host-routed system servers, chat messages and the optional desktop:
# the host checks their paths itself, and request_file_access asks the user
# about paths this chat may not use yet.
_HOST_SERVERS = ("yaam_conversation_isolation_sys", "yaam_file_preview_chat_sys", "yaam_html_chat_render_sys",
                 "yaam_subagent_name_sys", "yaam_task_chat_sys", "yaam_manage_chat_sys", "yaam_chat_messages", "yaam_notifications_sys", "yaam_chat_title_summary_sys",
                 "yaam_rdp_client", "yaam_post_message_editing_sys", "yaam_references_sys",
                 "yaam_send_chat_message_sys", "yaam_chat_terminal_sys")


def _key(name):
    return str(name or "").lower().replace("-", "_")


class Call:
    """One tool call, whatever the CLI's format."""

    def __init__(self, tool, arguments, cwd, provider=None):
        self.tool = str(tool or "")
        self.provider = provider
        self.arguments = arguments if isinstance(arguments, dict) else {}
        self.cwd = cwd if isinstance(cwd, str) and os.path.isabs(cwd) else os.getcwd()


def parse(provider, event):
    if provider == "grok":
        return Call(event.get("toolName") or event.get("tool_name"), event.get("toolInput") or event.get("tool_input"),
                    event.get("cwd") or event.get("workspaceRoot"))
    if provider == "antigravity":
        call = event.get("toolCall") if isinstance(event.get("toolCall"), dict) else {}
        roots = event.get("workspacePaths") if isinstance(event.get("workspacePaths"), list) else []
        return Call(call.get("name"), call.get("args"), roots[0] if roots else event.get("cwd"), provider)
    return Call(event.get("tool_name"), event.get("tool_input"), event.get("cwd"))


def answer(provider, reason):
    """The CLI's denial; None lets the call continue."""
    if reason is None:
        return None
    if provider in ("grok", "antigravity"):
        return {"decision": "deny", "reason": reason}
    return {"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny",
                                   "permissionDecisionReason": reason}}


# -- the files a call names

def _value_paths(value):
    if isinstance(value, str):
        return [value]
    if isinstance(value, list):
        return [item for item in value if isinstance(item, str)]
    return []


def _pathlike(text, cwd, *, mutation=False):
    from engine.shell_access import _URL
    if not text or _URL.match(text) or "\n" in text or len(text) > 4096:
        return False
    if text.startswith(("/", "~", "./", "../")) or text in (".", ".."):
        return True
    return mutation or os.path.lexists(os.path.join(cwd, text))


def _patch_operations(patch, cwd):
    """Codex's apply_patch format: the files it adds, changes, deletes and moves."""
    operations, current = [], None
    for line in patch.splitlines():
        for prefix, kind in (("*** Add File: ", "write"), ("*** Update File: ", "modify"),
                             ("*** Delete File: ", "delete")):
            if line.startswith(prefix):
                current = os.path.join(cwd, line[len(prefix):].strip())
                operations.append((kind, current))
                break
        else:
            if line.startswith("*** Move to: ") and current:
                operations.append(("move", current, os.path.join(cwd, line[len("*** Move to: "):].strip())))
    return operations


def _wrapped(call, arguments, env):
    """The MCP tool a CLI's own wrapper calls, checked as that tool: Antigravity's call_mcp_tool, and
    Grok's use_tool, with its arguments inline or in a JSON file it reads."""
    result, inner, inputs = [], arguments.get("tool_name"), arguments.get("tool_input")
    if "servername" in arguments or "toolname" in arguments:
        inner = f"{arguments.get('servername') or ''}__{arguments.get('toolname') or ''}"
        inputs = arguments.get("arguments")
    if isinstance(inputs, str):
        try:
            inputs = json.loads(inputs)
        except ValueError:
            inputs = {}
    for key in ("tool_input_file", "file"):
        value = arguments.get(key)
        if not isinstance(value, str) or not value:
            continue
        path = os.path.normpath(os.path.join(call.cwd, os.path.expanduser(value)))
        result.append(("read", path))
        try:
            if os.path.isfile(path) and os.path.getsize(path) <= 8 * 1024 * 1024:
                with open(path, encoding="utf-8") as handle:
                    loaded = json.load(handle)
                if key == "file" and isinstance(loaded, dict):
                    inner, inputs = loaded.get("tool_name", inner), loaded.get("tool_input")
                elif key == "tool_input_file":
                    inputs = loaded
        except (OSError, ValueError):
            pass
    if isinstance(inner, str) and inner and _key(inner.rsplit("__", 1)[-1]) not in ("use_tool", "call_mcp_tool"):
        result += operations(Call(inner, inputs if isinstance(inputs, dict) else {}, call.cwd), env)
    return result


def operations(call, env=None):
    """The file operations of one tool call, as (kind, path[, path])."""
    from engine.shell_access import analyze, code_paths
    tool, arguments = call.tool, call.arguments
    # MCP tools arrive as mcp__server__tool (Claude, Codex, Qwen) or server__tool (Grok).
    name = _key(tool.rsplit("__", 1)[-1])
    lowered = {_key(key): value for key, value in arguments.items()}
    # Grok's hook names the MCP tool use_tool calls, with use_tool's own arguments.
    if name in ("use_tool", "call_mcp_tool") or "tool_name" in lowered and any(
            key in lowered for key in ("tool_input", "tool_input_file", "file")):
        return _wrapped(call, lowered, env)
    if name in _NO_FILES or any(server in _key(tool) for server in _HOST_SERVERS):
        return []
    cwd = call.cwd
    for key in _CWD_KEYS:
        value = lowered.get(key)
        if isinstance(value, str) and value.strip():
            cwd = os.path.normpath(os.path.join(call.cwd, os.path.expanduser(value)))
            break
    result = [("cd", cwd)] if cwd != call.cwd else []
    # Codex's apply_patch arrives as {"command": patch}; other CLIs use input or patch.
    for key in ("command", "patch", "input"):
        value = lowered.get(key)
        if isinstance(value, str) and value.lstrip().startswith("*** Begin Patch"):
            return result + _patch_operations(value, cwd)
    # A shell command, as a string or an argument vector.
    for key in _COMMAND_KEYS:
        value = lowered.get(key)
        if isinstance(value, list) and all(isinstance(item, str) for item in value):
            if name in ("yaam_spawn_process",):
                value = shlex.join([*value, *_value_paths(lowered.get("args"))])
            else:
                value = shlex.join(value)
        if isinstance(value, str) and value.strip():
            if name == "yaam_spawn_process":
                value = shlex.join([value, *_value_paths(lowered.get("args"))])
            return result + analyze(value, cwd, env, recursive_reads=True)
    if name in ("python", "js_repl", "execute_code", "run_code"):
        return result + code_paths(str(lowered.get("code") or lowered.get("source") or ""), cwd, env,
                                   recursive_reads=True, language=lowered.get("language", name))
    kind = "read"
    if any(word in name for word in _DELETE_WORDS):
        kind = "delete"
    elif any(word in name for word in _MOVE_WORDS):
        kind = "move"
    elif any(word in name for word in _MODIFY_WORDS):
        kind = "modify"
    elif any(word in name for word in _WRITE_WORDS):
        kind = "write"
    if name in ("yaam_to_pdf", "yaam_audio_to_text", "yaam_screenshot", "yaam_browser"):
        for value in _value_paths(lowered.get("source")):
            result.append(("read", os.path.join(cwd, os.path.expanduser(value))))
        for value in _value_paths(lowered.get("path")):
            result.append(("write", os.path.join(cwd, os.path.expanduser(value))))
        return result
    sources, targets = [], []
    for key, value in lowered.items():
        # Agy edit_file replaces literal Target text inside Path.
        if call.provider == "antigravity" and tool == "edit_file" and key == "target":
            continue
        move_operand = kind == "move" and key in ("from", "to", "old", "new")
        if not move_operand and not any(part in key for part in ("path", "file", "dir", "folder", "target", "source", "destination",
                                            "location", "notebook", "uri", "image")):
            continue
        if key.endswith(("content", "contents", "count", "type", "format")):
            continue
        for text in _value_paths(value):
            text = text[len("file://"):] if text.startswith("file://") else text
            if not _pathlike(text, cwd, mutation=kind != "read"):
                continue
            path = os.path.normpath(os.path.join(cwd, os.path.expanduser(text)))
            if kind == "move" and any(part in key for part in ("target", "destination", "new", "to")):
                targets.append(path)
            else:
                sources.append(path)
    if name in ("glob", "list_dir", "find_by_name", "search_files"):
        pattern = lowered.get("pattern")
        if isinstance(pattern, str) and pattern.startswith(("/", "~")):
            from engine.shell_access import Analyzer
            sources.append(os.path.normpath(os.path.expanduser(Analyzer(cwd, env)._glob_root(pattern))))
    if kind == "move" and sources and targets:
        return result + [("move", source, targets[0]) for source in sources]
    if not sources and name in ("glob", "find_by_name", "grep", "grep_search", "list_directory", "ls", "search_file_content"):
        sources.append(cwd)
    if kind == "read" and name in ("glob", "find_by_name", "grep", "grep_search", "search_file_content", "search_files"):
        kind = "read_tree"
    # A move with an unrecognized destination cannot be authorized as a read.
    if kind == "move" and (sources or targets):
        return result + [("unresolved_move", (sources or targets)[0])]
    return result + [(kind, path) for path in sources]


# -- the decision

def _short(path):
    home = os.path.expanduser("~")
    return "~" + path[len(home):] if path == home or path.startswith(home + "/") else path


def decide(scope, call, env=None, *, checkpoint_selection=None):
    reason, created = _decide(scope, call, env, checkpoint_selection=checkpoint_selection)
    if reason and scope.get("subagent_parent_chat_id") and "ask" in reason.lower():
        from engine.child_permission_requests import deny_child_request
        denied = deny_child_request(scope, {"tool": call.tool, "detail": "autorizzazione per " + str(call.arguments)})
        return denied["message"], []
    return reason, created


def _decide(scope, call, env=None, *, checkpoint_selection=None):
    """The reason to deny *call*, or None; and the paths the model creates as its own."""
    from engine.file_access import Policy, canonical, within
    from engine.chat_access import effective_scope, load_created
    scope = effective_scope(scope)
    if checkpoint_selection:
        scope = {**scope, "subagent_selections": checkpoint_selection}
    boundary = subagent_call_boundary(scope, call) if scope.get("subagent_policy_version") else None
    if boundary:
        return boundary, []
    policy = Policy(scope, load_created(scope["root"], scope["chat_id"]))
    temp = scope.get("temp_dir") or ""
    output = scope.get("output_dir") or ""
    created = []
    for operation in operations(call, env):
        kind, raw = operation[0], operation[1]
        path = canonical(raw)
        shown = _short(raw)
        if kind == "unresolved_move":
            return "YAAM needs both the source and destination paths to authorize a move.", []
        if policy.project_store_alias(raw, path):
            return "YAAM requires the selected original path inside kb or codebase.", []
        if kind in ("move", "copy") and policy.project_store_alias(operation[2], canonical(operation[2])):
            return "YAAM requires the original destination path inside kb or codebase.", []
        if kind == "modify_tree" and within(policy.kb, path) and not within(path, policy.kb):
            return "YAAM blocked a recursive change spanning the project knowledge base.", []
        if kind in ("read", "read_tree", "cd"):
            if kind == "cd" and path == policy.root:
                continue  # The CLI may start here. Listing the directory is a separate read.
            if not (policy.can_read_tree(path) if kind == "read_tree" else policy.can_read(path)):
                if within(path, policy.kb) or within(path, policy.codebase):
                    selection = "cite the path or attach it"
                    if within(path, policy.kb):
                        selection += ", or select it in the KB picker"
                    return f"YAAM blocked this: to read {shown}, the user must {selection}.", []
                return (f"YAAM blocked this: this chat may not read {shown}. It reads only its own folder "
                        f"and what the user attached, typed, selected or approved. If you need it, ask the "
                        f"user with {REQUEST_TOOL}."), []
        elif kind in ("write", "modify", "modify_tree", "create"):
            exists = os.path.lexists(path)
            if exists and (kind != "create" or not os.path.isdir(path)):
                if not policy.can_modify(path):
                    if not policy._writable_target(path):
                        return f"YAAM blocked this: {shown} is managed by YAAM and cannot be changed.", []
                    return (f"YAAM blocked this: {shown} already exists and this chat may not change it in place. "
                            f"Copy it into {temp} and change the copy, or, if the user wants it changed in place, "
                            f"ask with {REQUEST_TOOL} (access write, and user_quote if the user's words in this "
                            f"chat already allow it)."), []
            elif not exists:
                if not policy.can_create(path):
                    return (f"YAAM blocked this: this chat may not create {shown}. Save results in {output} and "
                            f"working files in {temp}, or ask the user with {REQUEST_TOOL} (access write)."), []
                if policy.needs_record(path):
                    created.append(path)
        elif kind == "delete":
            if not policy.can_delete(path):
                return (f"YAAM blocked this: deleting {shown} needs the user's consent. Ask with {REQUEST_TOOL} "
                        f"(access delete)."), []
        elif kind in ("move", "copy"):
            target = canonical(operation[2])
            if kind == "copy":
                if os.path.isdir(path) and within(policy.kb, target):
                    return "YAAM blocked a directory copy spanning the project knowledge base.", []
                if not policy.can_read_tree(path):
                    return (f"YAAM blocked this: this chat may not read {shown}. If you need it, ask the user with "
                            f"{REQUEST_TOOL}."), []
                if not policy.can_write(target):
                    return (f"YAAM blocked this: this chat may not write {_short(operation[2])}. Save in {output} "
                            f"or {temp}, or ask the user with {REQUEST_TOOL} (access write)."), []
                if not os.path.lexists(target) and policy.needs_record(target):
                    created.append(target)
            else:
                if not policy.can_move(path, target):
                    return (f"YAAM blocked this: moving {shown} to {_short(operation[2])} needs the user's consent "
                            f"(renaming, or moving into or out of a folder this chat may not write). Ask with "
                            f"{REQUEST_TOOL} (access delete)."), []
                if policy._created(path) and policy.needs_record(target):
                    created.append(target)
    return None, created


def subagent_call_boundary(scope, call):
    """Apply hierarchy controls before a tool can use inherited capabilities."""
    from engine.subagents import is_spawn_tool, _generic_title
    from engine.subagent_capabilities import NATIVE_SUBAGENTS
    name = _key(call.tool.rsplit("__", 1)[-1].rsplit(".", 1)[-1])
    # Codex's dispatcher also concatenates native namespace and function
    # names, e.g. collaborationspawn_agent and multi_agent_v1send_input.
    for prefix in ("collaboration", "multi_agent_v1"):
        if name.startswith(prefix):
            name = name[len(prefix):].lstrip("_")
            break
    args = call.arguments
    codex_v1_spawn = name == "spawn_agent" and ("fork_context" in args or "multi_agent_v1" in call.tool)
    native_spawns = {_key(tool) for spec in NATIVE_SUBAGENTS.values() if spec for tool in spec["spawn"]}
    spawning = is_spawn_tool(name) or name in native_spawns or name in ("create_subagent", "browser_subagent")
    child = bool(scope.get("subagent_parent_chat_id"))
    if name == "define_subagent":
        if child:
            return "YAAM subagents cannot define or create further subagents."
        if (args.get("EnableMCPTools", args.get("enable_mcp_tools")) is not True
                or args.get("EnableSubagentTools", args.get("enable_subagent_tools")) is not False):
            return ("YAAM child definitions must inherit system MCP tools and cannot create further children: "
                    "set EnableMCPTools=true and EnableSubagentTools=false (older CLI: enable_mcp_tools and enable_subagent_tools).")
    if name in ("use_tool", "call_mcp_tool"):
        wrapped = {_key(key): value for key, value in args.items()}
        inner = wrapped.get("tool_name") or wrapped.get("toolname")
        inputs = wrapped.get("tool_input", wrapped.get("arguments", {}))
        for field in ("tool_input_file", "file"):
            value = wrapped.get(field)
            if not isinstance(value, str) or not value:
                continue
            from engine.file_access import Policy, canonical
            path = canonical(value, call.cwd)
            if not Policy(scope).can_read(path):
                return "YAAM cannot inspect a wrapped subagent call from an unauthorized argument file."
            try:
                if os.path.getsize(path) > 8 * 1024 * 1024:
                    return "The wrapped subagent tool argument file is too large."
                with open(path, encoding="utf-8") as handle:
                    loaded = json.load(handle)
                if field == "file" and isinstance(loaded, dict):
                    inner, inputs = loaded.get("tool_name", inner), loaded.get("tool_input")
                else:
                    inputs = loaded
            except (OSError, ValueError):
                return "YAAM could not inspect the wrapped tool argument file."
        if isinstance(inputs, str):
            try:
                inputs = json.loads(inputs)
            except ValueError:
                inputs = {}
        if inner:
            server = wrapped.get("servername") or ""
            return subagent_call_boundary(scope, Call(server + "__" + inner, inputs, call.cwd))
        if child:
            return "YAAM cannot verify a subagent's wrapped tool identity; use the named tool directly."
    controls = {"send_message", "sendmessage", "followup_task", "resume_agent", "interrupt_agent", "close_agent",
                "list_agents", "wait_agent", "wait", "read_agent_conversation", "read_agent_transcript",
                "get_conversation_history", "message_agent", "send_agent_message", "send_input", "taskoutput", "taskstop",
                "read_subagent", "stop_subagent", "message_subagent", "send_subagent_message"}
    controls.update(_key(tool) for spec in NATIVE_SUBAGENTS.values() if spec for action in ("message", "stop") for tool in spec[action])
    if not child and (name in controls or spawning):
        from engine.subagent_scope import archived_native_ids
        archived = archived_native_ids(scope)
        identity_keys = {"id", "ids", "agent", "agents", "agent_id", "agent_ids", "agentid", "agentids",
                         "thread_id", "thread_ids", "threadid", "session_id", "sessionid", "task_id", "taskid",
                         "target", "targets", "target_id", "target_ids", "targetid", "targetagentid",
                         "to", "recipient", "recipient_id", "recipientid", "conversationid", "conversationids",
                         "resume", "resume_from"}
        def targets(value, *, selected=False):
            if isinstance(value, dict):
                return [target for key, item in value.items() for target in targets(item, selected=_key(key) in identity_keys)]
            if isinstance(value, list):
                return [target for item in value for target in targets(item, selected=selected)]
            return [value] if selected and isinstance(value, str) else []
        selected_targets = targets(args)
        if name == "manage_subagents":
            if args.get("Action") == "kill" and (not isinstance(args.get("ConversationIds"), list)
                    or not args["ConversationIds"] or not all(isinstance(v, str) and v for v in args["ConversationIds"])):
                return "Antigravity kill requires explicit child conversation IDs."
            if archived and args.get("Action") in ("list", "kill_all"):
                return "Archived subagents are inaccessible to their parent. Use YAAM's active subagent list."
        broad_read = name in ("list_agents", "wait_agent", "wait", "read_agent_conversation",
                              "read_agent_transcript", "get_conversation_history", "taskoutput") and not selected_targets
        if archived and (name == "list_agents" or broad_read or any(value == "*" or value in archived for value in selected_targets)):
            return "Archived subagents are inaccessible to their parent. Use YAAM's active subagent list."
    if spawning:
        if child:
            return "YAAM subagents cannot create other subagents. Report the need in your output."
        inherited = scope.get("subagent_parent_configuration") or {}
        specifications = [args]
        if name == "invoke_subagent":
            from engine.agy_subagent_schema import specifications as agy_specifications
            if "TypeName" in args and isinstance(args.get("Prompt"), str):
                from engine.agy_checkpoint_blocks import SINGLE_BYTES
                if len(args["Prompt"].encode("utf-8")) > SINGLE_BYTES:
                    return ("Antigravity truncates long native assignments. Start this child with a shorter "
                            "assignment and deliver the remaining text in separate native messages of up to 47 KiB.")
            specifications = agy_specifications(args)
            if not isinstance(specifications, list) or not specifications or any(not isinstance(spec, dict) for spec in specifications):
                return "Antigravity invoke_subagent requires one native specification or a non-empty legacy Subagents list."
        from engine.subagent_capabilities import selection_for, selection_title
        if name == "invoke_subagent" and "TypeName" not in args and any(_key(key) in ("model", "effort", "reasoning_effort", "reasoningeffort") for key in args):
            return "Select settings on each supported native subagent specification."
        for specification in specifications:
            selected = selection_for(scope, selection_title(specification))
            fields = {_key(key): value for key, value in specification.items()}
            if name == "invoke_subagent" and "TypeName" in args:
                model = fields.get("model", "inherit")
                if model not in ("inherit", "flash_lite", "flash", "pro") or model != selected.get("model", "inherit"):
                    return "Use Model=inherit unless the user explicitly selected a supported Antigravity child model."
                fields.pop("model", None)
                selected = {key: value for key, value in selected.items() if key != "model"}
            for field, aliases in (("model", ("model",)), ("effort", ("effort", "reasoning_effort", "reasoningeffort"))):
                if (field in selected and selected[field] != inherited.get(field)
                        and not any(fields.get(alias) == selected[field] for alias in aliases)):
                    return ("The user selected " + field + "=" + selected[field] + " for this child. "
                            "Pass it to the native tool or report that the selected CLI cannot set it.")
                for alias in aliases:
                    if fields.get(alias) is not None and fields.get(alias) not in (inherited.get(field), selected.get(field)):
                        return ("Use the parent's model and effort unless the user selects an override in this turn "
                                "with a line such as 'Subagent: model=..., effort=...'.")
        if name == "spawn_subagent" and "resume_from" in args:
            from engine.subagent_scope import find_native_snapshot
            target = args["resume_from"]
            if not isinstance(target, str) or not target.strip() or not find_native_snapshot(scope, target):
                return "Choose an active, unambiguous native child of this parent for resume_from."
        if args.get("resume") or name == "spawn_subagent" and args.get("resume_from"):
            return None
        # Native children have their own output/tmp directories. Parent runtime
        # paths in an initial assignment cannot grant access to those files.
        for specification in specifications:
            assigned = specification.get("prompt") or specification.get("message") or specification.get("Task") or ""
            if name == "invoke_subagent":
                assigned = specification.get("Prompt", assigned)
            if isinstance(assigned, str) and any(str(scope.get(key) or "") + "/" in assigned
                    for key in ("output_dir", "temp_dir", "media_dir") if scope.get(key)):
                return ("The initial assignment refers to the parent's private output/tmp/media directory, "
                        "which the child does not inherit. No child was started. Use ordinary child-chat output "
                        "for dates or greetings; if a file is requested, let the child obtain its own paths from "
                        "get_conversation_scope. To use a parent's artifact, explicitly delegate that path after creation.")
        for specification in specifications:
            if codex_v1_spawn:
                from engine.codex_assignment import v1_task_title
                if not v1_task_title(args.get("message")):
                    return ("YAAM requires the first message line '[YAAM task title] Your specific title' "
                            "before native v1 spawn (short, non-generic, at most 80 characters), followed by the task. "
                            "Then use report_subagent_name with the returned exact native ID and that title. "
                            "The native v1 schema has no task_name argument.")
                continue
            title = specification.get("task_name") or specification.get("description") or specification.get("title")
            if name == "invoke_subagent":
                title = specification.get("Role", specification.get("role"))
            if not isinstance(title, str) or not title.strip() or len(title.strip()) > 80 or _generic_title(title.strip()):
                return "YAAM requires a short, specific task_name, description or native Role before spawning each subagent."
        if codex_v1_spawn and (args.get("fork_context") is not False or args.get("fork_turns", "none") != "none"):
            return "YAAM requires fork_context=false: a child must not inherit its parent's conversation. Supply its task explicitly."
        if name == "spawn_agent" and not codex_v1_spawn and args.get("fork_turns") != "none":
            return "YAAM requires fork_turns='none': a child must not inherit its parent's conversation. Supply its task explicitly."
    if not child:
        return None
    from engine.child_permission_requests import deny_child_request
    if name in ("request_file_access", "request_chat_access", "request_tool_access", "request_permissions",
                "request_permission", "askuserquestion", "ask_user_question", "yaam_ask_user", "elicitation"):
        return deny_child_request(scope, {"tool": call.tool, "detail": str(args)})["message"]
    from engine.child_tool_scope import tool_denial
    denied_tool = tool_denial(scope, call.tool)
    if denied_tool:
        return deny_child_request(scope, {"tool": call.tool, "detail": denied_tool})["message"]
    if name in controls or name == "list_conversations":
        return ("YAAM children cannot read, discover or message parents or sibling agents. "
                "Return results or missing information in ordinary output; YAAM will notify the parent.")
    from engine.manage_chat_mcp import TOOLS as chat_management_tools
    from engine.subagent_name_mcp import TOOL_NAMES as subagent_management_tools
    if name == "set_chat_title":
        return "Only the parent chat can summarize its first user message."
    if "yaam_manage_chat_sys" in _key(call.tool) or name in {_key(tool) for tool in chat_management_tools}:
        return "YAAM child chats cannot manage or discover global conversations."
    if name in {_key(tool) for tool in subagent_management_tools}:
        return "Only a parent may list, manage, resolve or delegate permissions to subagents."
    if (scope.get("native_parent_bridge") and not scope.get("native_mcp_authenticated")
            and any(server in _key(call.tool) for server in _HOST_SERVERS)):
        return ("This native child inherited a parent-scoped MCP connection. It cannot use that connection; "
                "use its own scoped capability or report the limitation in its output.")
    if name == "send_chat_message":
        target = args.get("target_id")
        if target == scope.get("subagent_parent_chat_id") or target not in scope.get("message_chat_ids", []):
            return ("A child may contact another chat only after an explicit @ authorization; it cannot message its parent. "
                    "Use the exact authorized chat ID from get_conversation_scope, not a contact label.")
    return None


def load_scope(path):
    from engine.scope_transport import load_scope_environment
    return load_scope_environment({"YAAM_CHAT_SCOPE_FILE": path}, required=True)


def load_hook_scope(path, provider, event):
    """A fast AGY tool can overtake the host's native PreInvocation receipt.

    Wait briefly for the host to publish its verified root identity. Never
    derive that identity from the tool call, or permit an unbound caller.
    """
    import time
    scope = load_scope(path)
    if (provider == "antigravity" and scope.get("enforce_native_subagent_scope")
            and isinstance(event.get("conversationId"), str) and event["conversationId"]):
        deadline = time.monotonic() + 2
        while not scope.get("native_parent_agent_id") and time.monotonic() < deadline:
            time.sleep(.02)
            scope = load_scope(path)
    return scope


def main(argv=None):
    import argparse
    parser = argparse.ArgumentParser(prog="file_access_hook")
    parser.add_argument("--provider", choices=PROVIDERS, required=True)
    parser.add_argument("--scope", required=True)
    args = parser.parse_args(argv)
    rewritten = None
    try:
        event = json.loads(sys.stdin.read() or "{}")
        if not isinstance(event, dict):
            raise ValueError("The hook input is not an object.")
        scope = load_hook_scope(args.scope, args.provider, event)
        schemas = scope.get("native_tool_schema_reads") if args.provider == "antigravity" else None
        from engine.subagent_scope import native_context_checkpoint_boundary, native_hook_event
        if scope.get("enforce_native_subagent_scope"):
            event = native_hook_event(event, args.provider, scope)
        native_name = (event.get("toolCall") or {}).get("name") if args.provider == "antigravity" else None
        if native_name == "send_message":
            from engine.agy_checkpoint_blocks import authorize
            if authorize(scope, event):
                sys.stdout.write(json.dumps({"decision": "allow"}))
                return 0
        if native_name in ("swarm", "run_workflow") and scope.get("subagent_policy_version"):
            raise ValueError("YAAM cannot scope Antigravity swarm or workflow agents to a direct child.")
        if (native_name == "manage_subagents" and scope.get("native_parent_agent_id")
                and event.get("agent_id") == scope["native_parent_agent_id"]
                and not scope.get("subagent_parent_chat_id")):
            call = parse(args.provider, event)
            if call.arguments.get("Action") == "kill":
                from engine.native_child_generations import parent_maintenance
                # The durable parent reset owns this exact single-target kill,
                # including archived and previously replaced generations.
                if parent_maintenance(scope, event, authorize=True) is True:
                    sys.stdout.write(json.dumps({"decision": "allow"}))
                    return 0
        authorized_selection = {}
        checkpoint = native_context_checkpoint_boundary(scope, event, authorized_selection=authorized_selection)
        if checkpoint:
            raise ValueError(checkpoint)
        from engine.native_mcp_routing import rewrite_from_hook
        # The router rechecks the scope/boundary and binds its ticket to the
        # actual hook caller. Never pass model-declared agent IDs as identity.
        rewritten = rewrite_from_hook(scope, args.provider, event)
        from engine.subagent_scope import native_child_scope
        if scope.get("enforce_native_subagent_scope"):
            scope = native_child_scope(scope, event)
            if scope.get("subagent_parent_chat_id"):
                # The native candidate may be bound between the first journal
                # read and this snapshot lookup. Its creation snapshot alone
                # never authorizes tools before the host commits the checkpoint.
                checkpoint = native_context_checkpoint_boundary(scope, event)
                if checkpoint:
                    raise ValueError(checkpoint)
        from engine.antigravity_tool_schemas import authorize_read
        schema_read = args.provider == "antigravity" and authorize_read(scope, parse(args.provider, event), schemas)
        if schema_read:
            rewritten = {"decision": "allow"}
        if rewritten:
            reason, created = None, []
        else:
            call = parse(args.provider, event)
            reason, created = decide(scope, call, checkpoint_selection=authorized_selection)
            if not reason and args.provider == "claude" and call.tool == "SendMessage":
                from engine.claude_context_control import child_resume_message
                message = call.arguments.get("message")
                restored = child_resume_message(scope, call.arguments.get("to"), message)
                if restored != message:
                    rewritten = {"hookSpecificOutput": {"hookEventName": "PreToolUse",
                                 "updatedInput": {**call.arguments, "message": restored}}}
        if created:
            from engine.chat_access import record_created
            record_created(scope["root"], scope["chat_id"], created,
                           expected_generation=scope.get("permission_generation", ""))
    except Exception as error:  # A failed check must never let the call through unchecked.
        reason = f"YAAM could not check this tool call's file access ({type(error).__name__}: {error}). Try again."
    output = answer(args.provider, reason) if reason else rewritten
    if output is not None:
        sys.stdout.write(json.dumps(output))
        sys.stdout.flush()
    return 0


# -- installing the hook in each CLI

def command(provider, scope_file):
    from engine.paths import engine_python
    return shlex.join([engine_python(), "-I", "-B", str(Path(__file__).resolve()), "--provider", provider,
                       "--scope", str(scope_file)])


def claude_settings(scope_file):
    """Claude Code's --settings entry (Grok and Qwen read the same shape)."""
    return {"PreToolUse": [{"matcher": "*", "hooks": [{"type": "command", "command": command("claude", scope_file),
                                                       "timeout": TIMEOUT_SECONDS}]}]}


def grok_hooks(scope_file):
    return {"hooks": {"PreToolUse": [{"hooks": [{"type": "command", "command": command("grok", scope_file),
                                                 "timeout": TIMEOUT_SECONDS}]}]}}


def qwen_settings(scope_file):
    return {"PreToolUse": [{"matcher": "*", "hooks": [{"type": "command", "command": command("qwen", scope_file),
                                                       "name": "yaam-file-access", "timeout": TIMEOUT_SECONDS}]}]}


def codex_hooks(scope_file):
    return {"hooks": {"PreToolUse": [{"matcher": "*", "hooks": [{"type": "command",
                                                                 "command": command("openai", scope_file),
                                                                 "timeout": TIMEOUT_SECONDS}]}]}}


def antigravity_hook(scope_file):
    return {"PreToolUse": [{"matcher": "*", "hooks": [{"type": "command",
                                                        "command": command("antigravity", scope_file),
                                                        "timeout": TIMEOUT_SECONDS}]}]}


if __name__ == "__main__":
    raise SystemExit(main())
