"""Chat-management actions for trusted application front ends.

A desktop can provide a native model picker, flush an open editor, or inject a
storage adapter. Only an outstanding adapter call is retained between requests.
Without adapters the same action runs to completion in the engine.
"""
import secrets
import threading
import time

from engine import chat_action_policy as policy, chat_catalog, chat_folders, chat_management_store, chat_records
from engine.permission_modes import DEFAULTS

_PENDING = {}
_LOCK = threading.Lock()


def public(kind, row):
    fields = ("id", "title", "identifier", "folderId", "provider", "model", "effort", "createdAt") if kind == "chat" else (
        "id", "name", "parentId", "createdAt")
    return dict({k: row.get(k) or "" for k in fields}, avatar=row.get("avatar") or row.get("avatarEmoji") or "",
                pinned=row.get("pinned") is True)


def checked(value, fallback):
    if not isinstance(value, dict) or not value.get("ok"):
        raise ValueError((value.get("error") or value.get("errorKey") if isinstance(value, dict) else "") or fallback)
    return value


def success(result, change=None):
    return dict(ok=True, result=dict(ok=True, **result) if "ok" not in result else result, change=change)


def name(fields, key):
    value = fields.get(key)
    value = chat_folders.name_value(value.strip(chat_folders.WHITESPACE)) if isinstance(value, str) else None
    if not value:
        raise ValueError("Enter a chat title." if key == "title" else "Enter a folder name.")
    return value


def avatar(fields):
    if fields.get("avatar") is None:
        return {}
    value = chat_folders.avatar_value(fields["avatar"])
    if value is None:
        raise ValueError("Choose one emoji.")
    return {"avatarEmoji": value}


class Action:
    def __init__(self, directory, actor, action, fields=None, authorization=None, catalog=None, language="en", lists=None):
        self.directory, self.actor, self.action = directory, actor, action
        self.fields = dict(fields) if isinstance(fields, dict) else {}
        if isinstance(self.fields.get("kind"), str):
            self.fields["kind"] = self.fields["kind"].strip().lower()
        self.authorization = authorization if isinstance(authorization, dict) else {}
        self.language, self.lists = language, lists
        if catalog is None and action != "create_chat" and directory and chat_folders.valid(actor, chat_folders.CHAT_ID):
            catalog = chat_catalog.catalog(directory, language, lists)
        self.catalog = catalog
        self.plan = self.authorize()
        self.iterator = self.execute()
        self.cursor = 0

    def authorize(self, state=None, expected=None):
        return policy.plan(self.directory, self.actor, self.action, self.fields, self.authorization,
                           self.catalog, state, expected)

    def check(self, state):
        row = self.plan["target"]
        return self.authorize(state, dict(id=row["id"], createdAt=row.get("createdAt"), parentId=self.plan.get("parentId")))

    def selection(self, id=None):
        provider = self.fields.get("provider")
        if not isinstance(provider, str) or provider not in DEFAULTS:
            raise ValueError("Unknown provider. Use openai, claude, grok, antigravity, or qwen.")
        model = self.fields.get("model")
        model = model.strip() if isinstance(model, str) else ""
        facts = yield "models", dict(provider=provider, id=id, hasModel=bool(model))
        if facts.get("locked"):
            raise ValueError("Wait for the CLI session to close before changing provider, model or effort.")
        if not facts.get("connected"):
            raise ValueError("That provider is not connected.")
        if not model:
            raise ValueError("Choose a model.")
        effort = self.fields.get("effort")
        error = policy.selection_error(facts.get("catalog"), model, effort)
        if error:
            raise ValueError(error)
        return dict(provider=provider, model=model, effort=effort or "")

    def execute(self):
        if not self.plan["ok"]:
            return self.plan
        action, fields, directory = self.action, self.fields, self.directory
        target = self.plan.get("target") or {}
        id = target.get("id")
        if action == "list_chats":
            return success(self.plan["result"])
        if action == "write_chat_message":
            return success(dict(id=id))
        if action == "create_chat":
            title = name(fields, "title")
            selection = yield from self.selection()
            spec = dict(title=title, **selection, **avatar(fields))
            created = checked((yield "create", spec), "Could not create the chat.")
            chat_management_store.record_creation(directory, "chat", created["id"], created["createdAt"], self.actor)
            label = (yield "identifier", created["identifier"]) if created.get("identifier") else ""
            chat = public("chat", dict(created, identifier=label, folderId=""))
            return success(dict(chat, ownedByCaller=True, messageCount=0), dict(action="created", kind="chat", chat=chat))
        if action == "delete_chat":
            value = checked((yield "beforeDelete", dict(id=id)), "Could not delete the chat.")
            result = dict(id=id, deleted=True)
            if value.get("handled"):
                return success(result)
            checked((yield "remove", dict(id=id, createdAt=target["createdAt"])), "Could not delete the chat.")
            yield "folders", dict(method="forgetChats", ids=[id])
            return success(result, dict(action="deleted", kind="chat", id=id))
        kind = fields.get("kind") if action == "move_chat_item" else "folder" if action.endswith("_folder") or "folder_" in action else "chat"
        if kind == "chat":
            if action == "read_chat_messages":
                offset, limit, content = [fields.get(key) if fields.get(key) is not None else default for key, default in
                                          (("offset", 0), ("limit", 50), ("content_offset", 0))]
                if any(type(v) is not int or not 0 <= v <= 2**53 - 1 for v in (offset, limit, content)) or not 1 <= limit <= 100:
                    raise ValueError("Use a non-negative offset and a limit from 1 to 100.")
            flushed = yield "flush", dict(id=id)
            if isinstance(flushed, dict) and flushed.get("ok") is False and not (flushed.get("timedOut") or flushed.get("skipped")):
                raise ValueError(flushed.get("error") or "Could not update the chat.")
            if action == "read_chat_messages":
                return success(chat_management_store.messages(directory, self.actor, id, target["createdAt"], offset=offset,
                    limit=limit, contentOffset=content, readGranted=id in (self.authorization.get("readChatIds") or []),
                    tagged=self.plan["tagged"]))
        if action == "move_chat_item":
            parent = self.plan["parentId"]
            checked((yield "folders", dict(method="move", kind=kind, id=id, parentId=parent)),
                    "Could not move the folder." if kind == "folder" else "Could not move the chat.")
            return success({"id": id, "folderId" if kind == "chat" else "parentId": parent},
                           dict(action="moved", kind=kind, id=id, parentId=parent))
        if action in ("set_chat_pinned", "set_chat_folder_pinned"):
            value = fields.get("pinned")
            if type(value) is not bool:
                raise ValueError("Pass pinned as true or false.")
            if kind == "chat":
                saved = checked((yield "change", dict(id=id, action="pin", value=value)), "Could not save the chat.")
            else:
                saved = checked((yield "folders", dict(method="setPinned", id=id, value=value)), "Could not save the folder.")
            result = dict(id=id, pinned=saved.get("pinned") is True)
            return success(result, dict(result, kind=kind, action="pinned" if kind == "chat" else "folder-pinned"))
        if action == "rename_chat":
            spec = dict(title=name(fields, "title"), **avatar(fields))
            saved = checked((yield "change", dict(id=id, action="appearance", value=spec)), "Could not rename the chat.")
            chat = public("chat", dict(target, title=saved["title"], avatar=saved.get("avatarEmoji", "")))
            change = dict(action="appearance", kind="chat", id=id, title=chat["title"])
            if "avatarEmoji" in spec:
                change["avatar"] = chat["avatar"]
            return success(chat, change)
        if action == "set_chat_settings":
            selection = yield from self.selection(id)
            saved = checked((yield "change", dict(id=id, action="selection", value=selection)), "Could not save the chat.")
            selected = {key: saved[key] for key in ("provider", "model", "effort")}
            return success(public("chat", dict(target, **selected)), dict(action="settings", kind="chat", id=id, **selected))
        if action == "delete_chat_folder":
            checked((yield "folders", dict(method="remove", id=id)), "Could not delete the folder.")
            return success(dict(id=id, deleted=True), dict(action="folder-deleted", kind="folder", id=id))
        title, appearance = name(fields, "name"), avatar(fields)
        if action == "create_chat_folder":
            saved = checked((yield "folders", dict(method="create", name=title, parentId=self.plan["parentId"])), "Could not create the folder.")
            folder = public("folder", saved["folder"])
            chat_management_store.record_creation(directory, "folder", folder["id"], folder["createdAt"], self.actor)
        else:
            saved = checked((yield "folders", dict(method="rename", id=id, name=title)), "Could not rename the folder.")
            folder = public("folder", {**target, **(saved.get("folder") or {}), "name": title})
        if appearance:
            saved = checked((yield "folders", dict(method="setAvatar", id=folder["id"], value=appearance["avatarEmoji"])),
                            "Could not save the folder avatar.")
            folder["avatar"] = saved.get("avatarEmoji") or ""
        if action == "create_chat_folder":
            return success(dict(folder, ownedByCaller=True), dict(action="folder-created", kind="folder", folder=folder))
        change = dict(action="folder-appearance", kind="folder", id=id, name=title)
        if appearance:
            change["avatar"] = folder["avatar"]
        return success(folder, change)

    def local(self, op, args):
        if op == "models":
            from engine import languages, model_catalog, preferences
            supported = [pack["id"] for pack in languages.load().get("languages", ())]
            settings = preferences.load(languages=supported).get("data") or {}
            connected = settings.get("connectors", {}).get(args["provider"]) == "connected"
            catalog = model_catalog.list_provider_models(args["provider"]) if connected and args["hasModel"] else None
            return dict(connected=connected, catalog=catalog)
        if op in ("beforeDelete", "flush"):
            return dict(ok=True)
        if op == "create":
            return chat_catalog.create(self.directory, args, self.lists)
        if op == "identifier":
            lists = self.lists if self.lists is not None else chat_catalog.identifiers.bundled()
            return chat_catalog.label(args, {w: i for i, w in enumerate(lists.get("en", []))}, lists.get(self.language, []))
        if op == "remove":
            return chat_catalog.remove(self.directory, **args)
        if op == "change":
            return chat_records.change(self.directory, **args)
        method = args["method"]
        params = {key: value for key, value in args.items() if key != "method"}
        while method in ("move", "remove"):
            snap = checked(chat_folders.execute("snapshot", self.directory), "Could not load chats.")
            check = self.check(snap["state"])
            if not check["ok"]:
                return check
            result = chat_folders.execute(method, self.directory, revision=snap["revision"], **params)
            if not result.get("conflict"):
                return result
        return chat_folders.execute(method, self.directory, **params)


def cleanup():
    now = time.monotonic()
    for key, (deadline, _) in list(_PENDING.items()):
        if deadline <= now:
            del _PENDING[key]


def advance(action, reply, ticket):
    try:
        while True:
            op, args = action.iterator.send(reply)
            if op in action.hooks:
                action.cursor += 1
                ticket = ticket or secrets.token_hex(24)
                with _LOCK:
                    cleanup()
                    if len(_PENDING) >= 256:
                        raise ValueError("Could not update the chat.")
                    _PENDING[ticket] = time.monotonic() + 180, action
                return dict(ticket=ticket, cursor=action.cursor, operation=op, args=args)
            reply = action.local(op, args)
    except StopIteration as done:
        return dict(outcome=done.value)
    except (ValueError, OSError, RuntimeError) as error:
        return dict(outcome=dict(ok=False, error=str(error)))


def begin(hooks=None, **request):
    action = Action(**request)
    action.hooks = set(hooks or ())
    return advance(action, None, None)


def resume(ticket, cursor, reply=None, error=None):
    with _LOCK:
        cleanup()
        entry = _PENDING.get(ticket)
        if not entry or cursor != entry[1].cursor:
            raise ValueError("The chat management request is no longer active.")
        _, action = _PENDING.pop(ticket)
    if error:
        return dict(outcome=dict(ok=False, error=error))
    return advance(action, reply, ticket)


def check(ticket, state):
    with _LOCK:
        cleanup()
        entry = _PENDING.get(ticket)
    if not entry:
        return dict(ok=False, error="The chat management request is no longer active.")
    result = entry[1].check(state)
    return result if not result["ok"] else None


METHODS = {"chat.manage": begin, "chat.manageReply": resume, "chat.manageCheck": check}
