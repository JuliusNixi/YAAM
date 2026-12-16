"""Local engine service for trusted UI clients. One UTF-8 JSON object per line."""
import json
import sys
from contextlib import nullcontext
from pathlib import Path

from engine.storage_io import directory_lock
from engine.chat_rewind_parent_view import overrides as rewound_child_views

from engine import (chat_actions, chat_action_policy, chat_action_quotes, chat_catalog, chat_checkpoint, chat_clock, chat_folders, chat_history_merge, chat_identifiers, chat_management_store, chat_media, chat_native_context, chat_queue, chat_records, chat_rewind, chat_subagent_history, chat_snapshot, codebase, editor_state, git_service, history_index, history_repair, knowledge, languages,
                    interaction_protocol, mailbox, message_bridge, native_child_offline, notebook_images, notebook_remote, notebook_settings, pasted_image, preferences, project_service, provider_sessions,
                    run_service, snippet, study_trace, subagent_archive, subagent_removal, subagent_tasks, terminal_launch, typing_session, workflow_edit, workspace_settings)


def _filesystem_access(method, params):
    # A rename checks for a collision before replacing its destination. Imports
    # also build entries over multiple writes. Coordinate both HTTP transports
    # on the actual tree, including callers using the KB directory form.
    if method in codebase.METHODS:
        return directory_lock(params["root"], write=method not in ("code.read", "code.stat", "code.list", "code.absolute"))
    if method in knowledge.METHODS and method not in ("kb.tree", "kb.codeTree"):
        directory = params.get("directory")
        if directory is None and params.get("root"):
            directory = Path(params["root"]) / "kb"
        if directory is not None:
            return directory_lock(directory, write=method not in ("kb.scan", "kb.read-file", "kb.locate-file"))
    return nullcontext()


def dispatch(method, params):
    if method == "service.describe":
        return {"version": 1, "methods": sorted(["service.describe", *METHODS])}
    if not isinstance(method, str) or method not in METHODS:
        raise ValueError("Unknown engine method.")
    if not isinstance(params, dict):
        raise ValueError("Expected an object of named parameters.")
    with _filesystem_access(method, params):
        return METHODS[method](**params)


def provider_models(provider):
    from engine.model_catalog import list_provider_models
    return list_provider_models(provider)


def grok_windows(models, cachePath=None):
    from engine.model_catalog import grok_windows as lookup
    return lookup(models, cachePath)


def native_message_source(**params):
    from engine.subagent_scope import valid_message_source
    return valid_message_source(**params)


def execute_command(command, payload=None):
    if command == "transcribe":
        raise ValueError("Open a transcribe session to process audio.")
    from engine.cli import json_command
    return json_command(command, lambda: payload)


def render_content(payload):
    from engine.rendering.__main__ import handle_request
    return handle_request(payload)


def rdp_request(**params):
    from engine.rdp_service import request
    return request(**params)


def list_shells():
    from engine.shells import list_shells as catalog
    return catalog()


METHODS = {
    **chat_actions.METHODS, **chat_catalog.METHODS, **chat_folders.METHODS, **chat_identifiers.METHODS, **chat_management_store.METHODS, **chat_media.METHODS, **chat_records.METHODS, **codebase.METHODS, **editor_state.METHODS,
    **git_service.METHODS, **history_index.METHODS, **knowledge.METHODS, **languages.METHODS, **mailbox.METHODS, **notebook_remote.METHODS,
    **notebook_settings.METHODS, **preferences.METHODS, **project_service.METHODS, **run_service.METHODS, **terminal_launch.METHODS, **workspace_settings.METHODS,
    "study.trace": study_trace.trace,
    "rdp.request": rdp_request,
    "media.storePng": pasted_image.store, "media.discardPng": pasted_image.discard,
    "interaction.request": interaction_protocol.request, "interaction.reply": interaction_protocol.reply,
    "workflow.copy": workflow_edit.copy, "workflow.paste": workflow_edit.paste,
    "hints.prepare": typing_session.prepare, "hints.predict": typing_session.predict,
    "snippet.capabilities": snippet.capabilities, "snippet.languages": snippet.language_map, "snippet.script": snippet.script,
    "messaging.targets": message_bridge.targets, "messaging.authorize": message_bridge.authorize, "messaging.envelope": mailbox.envelope,
    "engine.command": execute_command, "render.content": render_content,
    "chat.planAction": chat_action_policy.plan, "chat.resolveTarget": chat_action_policy.target,
    "chat.selectionError": chat_action_policy.selection_error,
    "native.purge": chat_subagent_history.purge, "native.context": chat_native_context.build, "native.maintenance": chat_native_context.maintenance,
    "native.messageSource": native_message_source, "native.checkpoint": native_child_offline.command, "native.pending": native_child_offline.pending,
    "queue.clock": chat_clock.deadline, "queue.transition": chat_queue.transition, "queue.followup": chat_queue.followup,
    "records.archiveChild": subagent_archive.archive, "records.removeChildren": subagent_removal.remove,
    "records.recoverChildren": subagent_archive.recover_rows,
    "records.rewoundChildren": rewound_child_views,
    "records.save": chat_checkpoint.save, "records.liveBoundary": chat_rewind.live_boundary, "records.cancelBoundary": chat_rewind.cancel_live_boundary,
    "records.finishRewind": chat_rewind.recover, "records.relatedSessions": chat_rewind.related_sessions,
    "records.invalidateSession": provider_sessions.invalidate,
    "records.snapshotFields": chat_snapshot.fields, "records.clearChildTasks": subagent_tasks.clear,
    "records.mergeIndex": chat_history_merge.merge_index, "records.mergeMessages": chat_history_merge.merge,
    "history.repair": history_repair.patches,
    "chat.folderTargets": chat_action_quotes.folder_targets, "chat.deletionObjects": chat_action_quotes.deletion_objects,
    "notebook.image": notebook_images.read, "shells.list": list_shells,
    "providers.models": provider_models, "providers.grokWindows": grok_windows,
}


def _invalid_constant(value):
    raise ValueError("Non-finite numbers are not valid JSON.")


def encode(response):
    return json.dumps(response, ensure_ascii=True, allow_nan=False, separators=(",", ":"))


def respond(line):
    identity = None
    try:
        request = json.loads(line, parse_constant=_invalid_constant)
        if not isinstance(request, dict):
            raise ValueError("Expected a request object.")
        if type(request.get("id")) not in (int, str):
            raise ValueError("Expected a string or integer request id.")
        identity = request["id"]
        result = dispatch(request.get("method"), request.get("params", {}))
        return encode({"id": identity, "result": result})
    except Exception as error:
        return encode({"id": identity, "error": str(error) or type(error).__name__})


def serve(source, destination):
    for line in source:
        destination.write(respond(line) + "\n")
        destination.flush()


def frame_request(request):
    identity, method, params = request["id"], request["method"], request.get("params", {})
    if type(identity) not in (int, str) or not isinstance(method, str) or not isinstance(params, dict):
        raise ValueError("Expected a request object.")
    if "paramsBytes" in request:
        count = request["paramsBytes"]
        if type(count) is not int or not 0 <= count <= 192 * 1024 * 1024 or "bodyBytes" in request:
            raise ValueError("Invalid engine frame.")
        return identity, method, params, "json", count
    if "bodyBytes" in request:
        count = request["bodyBytes"]
        if method == "study.trace" and type(count) is int and 0 <= count <= study_trace.BODY_LIMIT:
            return identity, method, params, "trace", count
        if method == "media.storePng" and type(count) is int and 0 <= count <= chat_media.LIMIT:
            return identity, method, params, "bytes", count
        if method == "media.read" and type(count) is int and 0 <= count <= 45 * 1024 * 1024:
            return identity, method, params, "utf8", count
        if type(count) is not int or count < 0 or count % 2 or method != "code.write":
            raise ValueError("Invalid editor frame.")
        return identity, method, params, "utf16le", count
    return identity, method, params, None, 0


def frame_result(identity, method, params, encoding, payload):
    if encoding == "json":
        params = json.loads(payload, parse_constant=_invalid_constant)
    elif encoding == "trace":
        result, data = study_trace.decode(body=payload, **params)
        response = {"id": identity, "result": result}
        if data:
            response.update(bodyEncoding="bytes", bodyBytes=len(data))
        return response, data
    elif encoding == "bytes":
        params["data"] = payload
    elif encoding == "utf16le":
        params["content"] = payload.decode("utf-16-le", "surrogatepass")
    elif encoding == "utf8":
        params["source"] = payload.decode("utf-8")
    if method == "media.read" and encoding != "json":
        data, ext = chat_media.image(**params)
        return {"id": identity, "result": {"extension": ext}, "bodyBytes": len(data), "bodyEncoding": "bytes"}, data
    if method == "rdp.request" and encoding is None and params.get("op") == "screen":
        from engine.rdp_service import screen_frame
        result, data = screen_frame(**params)
        response = {"id": identity, "result": result}
        if data:
            response.update(bodyEncoding="bytes", bodyBytes=len(data))
        return response, data
    result = dispatch(method, params)
    response = {"id": identity, "result": result}
    body = b""
    if encoding == "json":
        # The storage thread decodes its own reply. Electron's main loop
        # only transfers the buffer between the worker and this process.
        body = json.dumps(result, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8", "backslashreplace")
        response = {"id": identity, "bodyBytes": len(body), "bodyEncoding": "json"}
    elif method == "code.read" and "content" in result:
        content = result.pop("content")
        try:
            body = content.encode("latin1")
            codec = "latin1"
        except UnicodeEncodeError:
            body = content.encode("utf-16-le", "surrogatepass")
            codec = "utf16le"
        response.update(bodyBytes=len(body), bodyEncoding=codec)
    return response, body


def serve_frames(source, destination):
    """Share one interpreter. Independent I/O can finish out of request order."""
    from concurrent.futures import ThreadPoolExecutor
    from contextlib import ExitStack
    from threading import Lock, Semaphore
    from engine.provider_registry import SUPPORTED_PROVIDERS

    writer = Lock()
    capacity = Semaphore(64)
    documents = Semaphore(1)
    queues = {}

    def write(header, body=b""):
        message = encode(header).encode("ascii") + b"\n"
        with writer:
            destination.write(message)
            if body:
                destination.write(body)
            destination.flush()

    def complete(identity, method, params, document, encoding, payload):
        try:
            write(*frame_result(identity, method, params, encoding, payload))
        except Exception as error:
            write({"id": identity, "error": str(error) or type(error).__name__})
        finally:
            capacity.release()
            if document:
                documents.release()

    with ExitStack() as stack:
        for line in source:
            identity, document = None, False
            try:
                request = json.loads(line, parse_constant=_invalid_constant)
                identity, method, params, encoding, count = frame_request(request)
                if encoding == "utf16le" or count > 256 * 1024:
                    documents.acquire()
                    document = True
                payload = source.read(count) if count else b""
                if len(payload) != count:
                    return
                domain = method.partition(".")[0]
                lane = domain if domain in ("git", "code", "skills", "jupyter", "history", "records", "chat", "media", "queue", "render", "engine", "rdp") else "project"
                if domain == "providers":
                    provider = params.get("provider") if isinstance(params, dict) else None
                    lane = "catalog:" + (provider if provider in SUPPORTED_PROVIDERS else "cache")
                if lane not in queues:
                    queues[lane] = stack.enter_context(ThreadPoolExecutor(max_workers=1, thread_name_prefix=lane))
                capacity.acquire()
                queues[lane].submit(complete, identity, method, params, document, encoding, payload)
            except Exception as error:
                if document:
                    documents.release()
                write({"id": identity, "error": str(error) or type(error).__name__})


if __name__ == "__main__":
    if sys.argv[1:] == ["--frames"]:
        serve_frames(sys.stdin.buffer, sys.stdout.buffer)
    else:
        serve(sys.stdin.buffer, sys.stdout)
