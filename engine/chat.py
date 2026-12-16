"""Chat transport around the same provider/transcript engine used by workflows."""
import json
import os
import signal
import sys
import threading
from contextlib import ExitStack, redirect_stdout
from pathlib import Path

from engine.errors import EngineError
from engine.permission_modes import resolve_permission_mode
from engine.kb import mcps_from_kb_refs
from engine.providers import run_llm_cli
from engine import runtime
from engine.chat_interactions import ChatInteractions
from engine.chat_isolation import chat_isolation
from engine.chat_scope import build_chat_scope
from engine.conversation_isolation_mcp import prompt_with_chat_scope
from engine.subagent_communication import HINT as SUBAGENT_COMMUNICATION_HINT
from engine.chat_message_mcp import MESSAGE_HINT


def prompt_with_kb(prompt, refs):
    lines = []
    for item in refs if isinstance(refs, list) else []:
        if not isinstance(item, dict):
            continue
        kind = item.get("kind")
        if kind == "mcp":
            lines.append(f"- MCP {item.get('name') or ''}")
        elif kind in ("file", "folder"):
            location = str(item.get("path") or item.get("name") or "")
            if kind == "folder" and location == "MCP":
                lines.extend(f"- MCP {tool['name']}" for tool in mcps_from_kb_refs([item]))
                continue
            if location == "codebase" or location.startswith("codebase/"):
                continue
            target = location if Path(location).is_absolute() or location.startswith("kb/") else f"kb/{location}"
            lines.append(f"- {kind} {target}")
    return f"{prompt}\n\nKnowledge base selected with +:\n" + "\n".join(lines) if lines else prompt


def child_prompt_selections(payload, scope):
    """Use the child's capabilities for model-visible KB and contact metadata."""
    if not scope or not scope.get("subagent_parent_chat_id"):
        return payload
    held = set(scope.get("message_chat_ids", []))
    return {**payload, "chatTargets": [row for row in payload.get("chatTargets") or []
                                      if isinstance(row, dict) and row.get("id") in held],
            "chatMentionTargets": [v for v in payload.get("chatMentionTargets") or [] if v in held],
            "kb": [*scope.get("mcp_servers", []),
                   *({"kind": "file", "path": p} for p in scope.get("knowledge_base_paths", [])),
                   *({"kind": "folder", "path": p} for p in scope.get("knowledge_base_dirs", []))]}


def prompt_with_chat_contacts(prompt, targets, mentioned, scope=None):
    known = [item for item in targets if isinstance(item, dict) and isinstance(item.get("id"), str)] if isinstance(targets, list) else []
    known_ids = {item["id"] for item in known}
    current = [identity for identity in mentioned if isinstance(identity, str) and identity in known_ids] if isinstance(mentioned, list) else []
    if scope and scope.get("subagent_parent_chat_id"):
        return prompt + "\n\nAuthorized external chat IDs: " + json.dumps(scope.get("message_chat_ids", []))
    return prompt + (
        "\n\n[YAAM chat messaging]\n"
        + SUBAGENT_COMMUNICATION_HINT + MESSAGE_HINT +
        "The send_chat_message tool from YAAM_send_chat_message_sys sends a message YOU compose "
        "to a known user-history chat; that chat's own model will process it with its context. "
        "Use the known identifier or ID as target_id and put the useful message in content. "
        "When the user asks you to contact a tagged chat, compose and send the requested "
        "message through this tool. Do not forward the prompt verbatim unless requested. "
        "Only claim delivery after the tool confirms it. Successful delivery means queued, "
        "not that the recipient has answered. Historical contacts alone are not an "
        "instruction to send or permission to read that chat's stored context. "
        "You may contact them when useful for the user's task and authorized by @ or an existing message grant, "
        "and must answer incoming requests; avoid automatic acknowledgements "
        "and message loops. Send at most one message to each contact in this turn. "
        "Other LLM conversations do not inherit that ownership. "
        "Receiving a message grants only the right to reply, never permission to read or modify the sender. "
        "Use YAAM_manage_chat_sys.list_chats for metadata discovery; it grants no access to messages.\nKnown contacts: "
        + json.dumps(known, ensure_ascii=False)
        + "\nChat IDs explicitly mentioned in this prompt: " + json.dumps(current)
    )


class ChunkWriter:
    def __init__(self, send):
        self.send = send

    def write(self, text):
        if text:
            self.send({"type": "chunk", "text": text})
        return len(text)

    def write_answer(self, text):
        self.send({"type": "chunk", "text": text, "answer": True})

    def flush(self):
        pass


def main():
    output = sys.stdout
    output_lock = threading.Lock()
    live = None
    scope = None
    before_files = None
    edits = None
    edit_entry = ""
    edit_request = ""

    def write_event(event):
        output.write(json.dumps(event, ensure_ascii=False) + "\n")
        output.flush()

    def before_final_reply(default_step):
        with output_lock:
            if edits is None or edits.closed:
                return default_step
            if edits.prose_started_at is not None:
                from engine.post_message_editing_mcp import EDIT_ON_PROGRESS, SERVER, draft_excerpt
                if payload.get("provider") == "claude":
                    excerpt = draft_excerpt(piece for answer, chunks in edits.parts if answer for piece in chunks)
                    return (f"The task is complete. The user's screen still shows your earlier text: {excerpt}. "
                            "If any earlier line in your visible reply still announces "
                            f"this work, call mcp__{SERVER}__update_message now. Remove that line and put "
                            "the verified outcome in its place. Keep useful details. Your final text block "
                            "can add the supporting evidence. If all earlier lines are current, answer normally.")
                return "You already wrote public text earlier in this reply. " + EDIT_ON_PROGRESS + " " + default_step
            if edits.versions and payload.get("provider") == "claude":
                return ("Your latest revision is already visible to the user. End the turn if it answers "
                        "their request. Add only any outcome or verification still missing from that revision.")
            return default_step

    def update_message(text):
        from engine.post_message_editing_mcp import checkpoint
        with output_lock:
            if edits is None or runtime.is_cancelled() or (live and (live.closed or live.completed)):
                raise ValueError("There is no running assistant reply.")

            def save(content, answer, versions, times):
                checkpoint(scope, edit_entry, content, answer, versions, times)
                if live:
                    live.message_edited = True
                write_event({"requestId": edit_request, "type": "message_edit", "content": content,
                             "answer": answer, "messageVersions": versions, "messageVersionTimes": times})

            return edits.replace(text, save)

    def send(event):
        nonlocal edits, edit_entry, edit_request
        if typing_hints and event.get("type") in ("chunk", "subagent", "interaction", "context"):
            return
        if event.get("type") == "result":
            from engine.chat_access import now
            selection = live.payload if live is not None else payload
            result = event["result"]
            result["completedAt"] = now()
            from engine.conversation_context import attach_turn_files
            attach_turn_files(result, live.scope if live else scope, live.before_files if live else before_files)
            if isinstance(selection, dict):
                result["generation"] = {key: selection[key] for key in ("provider", "model", "effort")
                                        if isinstance(selection.get(key), str)}
        if live is not None:
            event = {"requestId": live.request_id, **event}
        with output_lock:
            if edits is not None:
                kind = event.get("type")
                if kind == "session" and event.get("status") == "active" and event["requestId"] != edit_request:
                    from engine.post_message_editing_mcp import MessageEdits
                    edits = MessageEdits()
                    edit_entry = live.payload.get("sourceQueueEntryId")
                    edit_request = live.request_id
                elif kind == "chunk" and event.get("requestId", edit_request) == edit_request:
                    edits.append(event["text"], event.get("answer") is True)
                elif kind == "result" and event["result"].get("requestId") == edit_request:
                    edits.finish(event["result"])
            write_event(event)

    def stop(_signum, _frame):
        runtime.request_halt()

    runtime.reset()
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    request_id = ""
    interactions = None
    isolation = ExitStack()
    management = None
    compaction = False
    provider_compaction = False
    typing_hints = False
    slash_state = None
    matched = None
    native_prompt = None
    slash_request = False
    subagent_compaction_records = []
    names = None
    result = {}
    payload = None
    try:
        # One reader owns stdin from the first byte: it demultiplexes initial
        # requests, follow-ups, and permission replies without buffered loss.
        interactions = ChatInteractions(sys.stdin, send)
        payload = interactions.receive_message()
        if not isinstance(payload, dict):
            raise EngineError("Invalid chat request.")
        typing_hints = payload.get("typingHints") is True
        if typing_hints:
            from engine.typing_hints import streaming_hints
            isolation.enter_context(streaming_hints(send))
        request_id = str(payload.get("requestId") or "")
        chat_id = str(payload.get("conversationId") or "").strip()
        if chat_id:
            os.environ["YAAM_WHITEBOARD_ID"] = chat_id
            os.environ["YAAM_STUDY_DOCS_ID"] = chat_id
        else:
            os.environ.pop("YAAM_WHITEBOARD_ID", None)
            os.environ.pop("YAAM_STUDY_DOCS_ID", None)
        board_title = str(payload.get("whiteboardTitle") or "").strip()
        if board_title:
            os.environ["YAAM_WHITEBOARD_TITLE"] = board_title[:80]
            os.environ["YAAM_STUDY_DOCS_TITLE"] = board_title[:80]
        else:
            os.environ.pop("YAAM_WHITEBOARD_TITLE", None)
            os.environ.pop("YAAM_STUDY_DOCS_TITLE", None)
        compaction = payload.get("mode") == "compact"
        provider_compaction = payload.get("mode") == "provider_compact"
        permission_mode = payload.get("permissionMode", "ask")
        permission_mode = resolve_permission_mode(payload.get("provider"), permission_mode)["value"]
        prompt = "/compact" if provider_compaction else str(payload.get("prompt") or "")
        if not prompt.strip():
            raise EngineError("No command configured.")
        scope = build_chat_scope(payload, Path(payload.get("cwd") or Path.cwd()))
        payload = child_prompt_selections(payload, scope)
        selected_mcps = mcps_from_kb_refs(scope.get("mcp_servers") if scope else payload.get("kb"))
        inherited = (scope or {}).get("subagent_configuration")
        # A child chat inherits its ordinary responder. The independent,
        # tool-free writing assistant still uses YAAM's global selection.
        if isinstance(inherited, dict) and not typing_hints:
            if payload.get("managedSubagent") is True:
                # EOF ends the owner's lease even when its process dies while
                # the provider is still blocked on work of its own.
                def halt_on_disconnect():
                    interactions.closed.wait()
                    runtime.request_halt()
                threading.Thread(target=halt_on_disconnect, daemon=True).start()
            payload = dict(payload)
            for key in ("provider", "model", "effort", "permissionMode"):
                if inherited.get(key) is not None:
                    payload[key] = inherited[key]
            permission_mode = resolve_permission_mode(payload.get("provider"), payload.get("permissionMode", "ask"))["value"]
        isolation.enter_context(chat_isolation(scope))
        if scope and not compaction and not provider_compaction and not typing_hints:
            # The model's request_file_access calls reach the user as approval cards;
            # host reads follow the sandbox selected for the CLI.
            from engine.chat_scope import user_texts
            from engine.live_scope import access_requests, native_read_limit, read_limit
            isolation.enter_context(access_requests(interactions.request, user_texts(
                payload, Path(payload.get("cwd") or Path.cwd()))))
            isolation.enter_context(read_limit(native_read_limit(
                str(payload.get("provider") or ""), permission_mode, Path(payload.get("cwd") or Path.cwd()))))
        if compaction and scope:
            from engine.subagent_memory import history_for_request, compaction_subagent_records
            children = compaction_subagent_records(history_for_request(payload, scope))
            if children:
                subagent_compaction_records = children
                if payload.get("compactionStep") is not True:
                    prompt += "\n\n[YAAM mandatory subagent summary records]\n" + json.dumps(children, ensure_ascii=False)
        if payload.get("liveSession") is True and not compaction and not provider_compaction:
            from engine.live_chat import LiveChatSession
            from engine.live_scope import live_scope_bridge
            bridge = None if typing_hints else isolation.enter_context(live_scope_bridge(scope))
            live = LiveChatSession(payload, interactions, send, scope, bridge)
        elif not (compaction or provider_compaction or typing_hints):
            from engine.conversation_context import artifact_versions
            before_files = artifact_versions(scope)
        if typing_hints:
            from engine.typing_hints import context_for_request
            prompt = context_for_request(payload, scope)
        elif not compaction and not provider_compaction:
            prompt = prompt_with_chat_scope(prompt, scope)
            from engine.conversation_context import prompt_with_durable_state
            prompt = prompt_with_durable_state(prompt, scope)
            from engine.subagent_memory import history_for_request, prompt_with_subagent_summaries
            from engine.subagent_name_mcp import naming_scope
            subagent_history = history_for_request(payload, scope, fresh_parent=True)
            if not typing_hints:
                names = isolation.enter_context(naming_scope(history=subagent_history,
                    scope=scope, config={**{key: payload.get(key) for key in ("provider", "model", "effort", "permissionMode")},
                                         "mcpServers": selected_mcps},
                    on_control=live.request_subagent_control if live else None, ask=interactions.request,
                    on_change=lambda record: send({"type": "subagent", "subagent": record}),
                    on_notification=lambda event: send({"type": "subagent_notification", "events": [event]}),
                    on_resolution=lambda resolution: send({"type": "subagent_resolution", "resolution": resolution})))
                names.managed.on_tasks = lambda event: send({"type": "tasks", **event})
                names.managed.on_request = interactions.request_manage
            if not typing_hints and scope:
                # The task list belongs to a conversation: only a chat turn with
                # its own transcript owns one and receives the task tools.
                from engine.chat_task_mcp import prompt_with_chat_tasks, task_scope, tasks_for_request
                chat_tasks = tasks_for_request(payload, scope)
                task_bridge = isolation.enter_context(task_scope(chat_tasks, on_change=lambda tasks: send({"type": "tasks", "tasks": tasks}),
                    on_scoped_change=lambda event: send({"type": "tasks", **event})))
                # The user emptied the completed tasks while this engine keeps the list.
                interactions.bind_tasks_control(lambda message: task_bridge.clear_completed(message["taskIds"])
                    if message.get("action") == "clear_completed" and isinstance(message.get("taskIds"), list) else None)
                if live is not None:
                    # Its turns may not end while the list has open work (automatic continuation).
                    live.task_bridge = task_bridge
                prompt = prompt_with_chat_tasks(prompt, task_bridge.snapshot())
                # History tools share the task list's lifetime: a real chat turn,
                # not compaction or typing hints. The host applies each action.
                from engine.notification_mcp import notification_scope
                isolation.enter_context(notification_scope(chat_id, lambda action, fields: interactions.request_manage(action, fields)))
                from engine.kb import RDP_MCP
                if RDP_MCP in selected_mcps:
                    from engine.rdp_client_mcp import rdp_scope
                    isolation.enter_context(rdp_scope(scope, interactions.request_manage))
                from engine.manage_chat_mcp import manage_scope
                management = isolation.enter_context(manage_scope(chat_id, interactions.request_manage))
                from engine.chat_terminal_mcp import prompt_with_terminals
                prompt = prompt_with_terminals(prompt, scope)
                management.terminal_entry = lambda: edit_entry or ""
                management.terminal_review = lambda request: interactions.request(request, timeout=300)
                names.child_references = {}
                from engine.post_message_editing_mcp import MessageEdits
                edits = MessageEdits()
                edit_entry = payload.get("sourceQueueEntryId")
                edit_request = request_id
                management.update_message = update_message
                management.references.edited_answer = lambda: edits.answer() if edits.versions else None
                task_bridge.before_final_reply = before_final_reply
                management.title_entry = scope.get("title_summary_entry")
                if live is not None:
                    live.title_bridge = management
                    live.references = management.references
                if management.title_entry:
                    from engine.chat_title_summary_mcp import HINT as title_hint
                    prompt = title_hint + "\n\n" + prompt
        if runtime.is_halted():
            result = {"ok": False, "cancelled": True, "stdout": "", "stderr": ""}
        elif provider_compaction:
            from engine.provider_compaction import run_provider_compaction
            with redirect_stdout(ChunkWriter(send)):
                result = run_provider_compaction(
                    str(payload.get("provider") or ""), str(payload.get("model") or ""),
                    Path(payload.get("cwd") or Path.cwd()), payload.get("providerSession"),
                    timeout_ms=int(payload.get("timeoutMs") or 0),
                    instructions=str(payload.get("compactInstructions") or ""),
                    on_context=lambda used, total: send({"type": "context", "context": {"used": used, "total": total}}),
                    on_context_snapshot=lambda context: send({"type": "context", "context": context}),
                )
            result["cancelled"] = bool(result.get("cancelled")) or runtime.is_halted()
            result["ok"] = result.get("code") == 0 and not result["cancelled"]
        else:
            from engine.slash import execute_slash, is_slash_prompt, list_commands, match_slash, slash_source
            kb = [] if compaction else payload.get("kb") or []
            source = slash_source(payload)
            matched = None
            if not compaction and not typing_hints and is_slash_prompt(source):
                slash_request = True
                listed = list_commands(str(payload.get("provider") or ""), payload.get("cwd"), include_parameters=False)
                if listed.get("ok") is False:
                    errors = listed.get("errors") or []
                    raise EngineError((errors[0].get("key") if errors else None) or "Could not read the provider command catalog.")
                matched = match_slash(listed.get("commands") or [], source)
                if not matched and listed.get("errors"):
                    raise EngineError(listed["errors"][0]["key"])
                if (matched and payload.get("provider") == "claude"
                        and matched["command"].get("executionMode") == "prompt"
                        and matched["args"] not in (["-h"], ["--help"])
                        and not (matched["command"].get("cliCommand") and matched["args"] and matched["args"][0].startswith("-"))):
                    native_prompt = matched["raw"]
                    matched = None
                if (matched and payload.get("provider") == "openai"
                        and matched["name"] in ("exec", "e") and matched["args"]
                        and matched["args"][0] not in ("resume", "fork", "review", "help")
                        and not any(arg.startswith("-") for arg in matched["args"])):
                    # A plain /exec prompt is a normal agent turn. Keep the
                    # selected model, effort, approval bridge, scope and history.
                    prompt += "\n\n[YAAM /exec request]\n" + " ".join(matched["args"])
                    matched = None
            if matched:
                prompt = prompt_with_subagent_summaries(prompt, subagent_history,
                    include_empty=bool(scope and not scope.get("subagent_parent_chat_id")))
                from engine.slash_sessions import retained_slash_session, execute_retained_slash
                with redirect_stdout(ChunkWriter(send)):
                    with retained_slash_session(str(payload.get("provider") or ""),
                            str(payload.get("model") or ""), matched,
                            payload.get("providerSession")) as slash_state:
                        result = execute_retained_slash(slash_state, lambda command: execute_slash(
                            str(payload.get("provider") or ""),
                            command,
                            Path(payload.get("cwd") or Path.cwd()),
                            timeout_ms=int(payload.get("timeoutMs") or 30000),
                            request_context={"command": matched["command"],
                                             "model": str(payload.get("model") or ""),
                                             "effort": str(payload.get("effort") or ""),
                                             "permission_mode": permission_mode,
                                             "on_interaction": interactions.request if interactions else None,
                                             "payload": payload, "prompt": prompt,
                                             "timeout_ms": int(payload.get("timeoutMs") or 30000)},
                        ), Path(payload.get("cwd") or Path.cwd()),
                           timeout_ms=int(payload.get("timeoutMs") or 30000))
                    if (management and management.title_entry and management.title_result is None
                            and result.get("code") == 0 and not runtime.is_halted()):
                        # Local commands do not enter the model turn. Ask only for the title
                        # and keep the native command's output and session as the user response.
                        title_prompt = (
                            "The host already processed this first user message as a native CLI command. "
                            "Call YAAM_chat_title_summary_sys.set_chat_title with a short summary in its "
                            "original language. Do not execute the command again. First user message: "
                            + json.dumps(source, ensure_ascii=False))
                        with redirect_stdout(ChunkWriter(lambda event: None)):
                            run_llm_cli(payload.get("provider"), payload.get("model"), payload.get("effort"),
                                        title_prompt, Path(payload.get("cwd") or Path.cwd()),
                                        timeout_ms=int(payload.get("timeoutMs") or 30000),
                                        permission_mode=permission_mode, on_interaction=interactions.request)
            else:
                if not compaction and not typing_hints:
                    from engine.provider_sessions import invalidate_provider_session
                    invalidate_provider_session()
                chat_messages = not compaction and bool(os.environ.get("YAAM_CHAT_MESSAGE_URL") and os.environ.get("YAAM_CHAT_MESSAGE_TOKEN"))
                if not compaction and not typing_hints:
                    prompt = prompt_with_kb(prompt, kb)
                if chat_messages and not typing_hints:
                    prompt = prompt_with_chat_contacts(prompt, payload.get("chatTargets"), payload.get("chatMentionTargets"), scope)
                if names:
                    if payload.get("checkpointMaintenance"):
                        prompt = prompt_with_subagent_summaries(prompt, subagent_history, include_empty=True)
                    else:
                        prompt = names.prepare_request(prompt, payload, include_inventory=True)
                with redirect_stdout(ChunkWriter(send)):
                    result = run_llm_cli(
                    str(payload.get("provider") or ""),
                    str(payload.get("model") or ""),
                    str(payload.get("effort") or ""),
                    prompt,
                    Path(payload.get("cwd") or Path.cwd()),
                    on_context=lambda used, total: send({
                        "type": "context", "context": {"used": used, "total": total}
                    }),
                    on_context_snapshot=lambda context: send({"type": "context", "context": context}),
                    mcps=[] if compaction or typing_hints else selected_mcps,
                    permission_mode=permission_mode,
                    on_interaction=interactions.request if interactions and not compaction and not typing_hints else None,
                    chat_messages=chat_messages,
                    compaction=compaction,
                    **({"native_prompt": native_prompt} if native_prompt and not (names and names.deferred_request) else {}),
                    **({"typing_hints": True} if typing_hints else {}),
                    on_subagent=None if compaction else (lambda payload: send({"type": "subagent", "subagent": payload})),
                    **({"live_session": live} if live is not None else {}),
                )
            result["cancelled"] = bool(result.get("cancelled")) or runtime.is_halted()
            result["ok"] = result.get("code") == 0 and not result["cancelled"]
            if (result["ok"] and management and management.title_entry and management.title_result is None
                    and (not live or matched)):
                from engine.chat_title_summary_mcp import MISSING
                result.update(ok=False, code=1, errorKey=MISSING)
            if result["ok"] and management and not matched and not live and not payload.get("checkpointMaintenance"):
                problem = management.references.problem(result)
                if problem:
                    result.update(ok=False, code=1, errorKey=problem)
            if matched and live:
                live.references = None  # The host, rather than a model, produced this command result.
            if compaction and result["ok"]:
                result["subagentLedger"] = subagent_compaction_records
                # Keep the task ledger even if the summarizing model omits it.
                # Rolling steps receive the ledger separately: appending it to
                # every intermediate summary could exceed their prose budget.
                if subagent_compaction_records and payload.get("compactionStep") is not True:
                    result["output"] = str(result.get("output") or result.get("stdout") or "").rstrip() + (
                        "\n\n[YAAM subagent ledger]\n" + json.dumps(subagent_compaction_records, ensure_ascii=False))
    except (EngineError, OSError, ValueError, TypeError) as error:
        timed_out = (compaction or provider_compaction) and str(error) in ("Execution timed out.", "Context compaction timed out.", "Native provider compaction timed out.")
        timeout_key = "Native provider compaction timed out." if provider_compaction else "Context compaction timed out."
        result = {"ok": False, "cancelled": runtime.is_halted(), "errorKey": timeout_key if timed_out else str(error),
                  "stderr": "", **({"timedOut": True} if timed_out else {})}
    finally:
        if names and not names.scope.get("subagent_parent_chat_id"):
            try:
                for hub in names.hubs:
                    if callable(getattr(hub, "finish", None)):
                        hub.finish()
                names.poll_notifications()
            except (EngineError, OSError, ValueError) as error:
                if result.get("ok"):
                    result.update(ok=False, code=1, errorKey=str(error))
        if interactions:
            interactions.close()
        if slash_request and slash_state is None:
            from engine.slash_sessions import retained_provider_metadata
            slash_state = {"providerSession": retained_provider_metadata(
                str(payload.get("provider") or ""), str(payload.get("model") or ""),
                payload.get("providerSession"))}
        isolation.close()
    if slash_state is not None and slash_state.get("providerSession"):
        result["providerSession"] = slash_state["providerSession"]
    if matched:
        # The native command is a one-shot invocation. Tell the host before it
        # settles the result so a following normal message starts a new runner.
        result["sessionClosed"] = True
    if live is not None:
        live.finish(result)
        if live.last_result and not live.last_result["ok"]:
            return 1
    else:
        result["requestId"] = request_id
        send({"type": "result", "result": result})
    return 0 if result.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
