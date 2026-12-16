"""Resolve chat-management requests using authenticated grants and creation receipts."""
import re

from engine import chat_action_quotes as quotes, chat_catalog, chat_folders
from engine.chat_management_store import _owns, ownership

CHAT_ACTIONS = {"rename_chat", "delete_chat", "set_chat_settings", "set_chat_pinned", "read_chat_messages", "write_chat_message"}
FOLDER_ACTIONS = {"rename_chat_folder", "delete_chat_folder", "set_chat_folder_pinned"}
CLARIFY = "The folder id must clarify the folder named in the preceding request for this action."
TAG = "Ask the user to authorize this chat with an explicit @ tag."
FOLDER = ("Ask the user to authorize this folder by name and pass their whole sentence as user_quote. "
          "For duplicate names ask the user to identify the intended folder by id.")


def resolve(kind, rows, query, clarified=""):
    name = query.strip(chat_folders.WHITESPACE) if isinstance(query, str) else ""
    if not name or chat_folders.units(name) > 200 or chat_folders.CONTROL.search(name):
        raise ValueError("Name the chat by its id, its identifier, or its exact title." if kind == "chat"
                         else "Name the folder by its id or its exact name.")
    for row in rows:
        if row["id"] == name:
            return row
    key = quotes.name_key(name)
    for field in (("identifier", "title") if kind == "chat" else ("name",)):
        hits = [r for r in rows if r.get(field) and quotes.name_key(r[field]) == key]
        if len(hits) == 1:
            return hits[0]
        if hits:
            if kind == "chat":
                raise ValueError("Several chats share that identifier. Use the chat id." if field == "identifier"
                                 else "Several chats share that title. Use the chat id.")
            for row in hits:
                if row["id"] == clarified:
                    return row
            raise ValueError("Several folders share that name. Ask the user which folder id they intend.")
    raise ValueError("No chat matches that id, identifier, or title." if kind == "chat" else "No folder matches that id or name.")


def matches(kind, rows, query, target, clarified=""):
    try:
        return resolve(kind, rows, query, clarified)["id"] == target
    except ValueError:
        return False


def plan(directory, actor, action, fields=None, authorization=None, catalog=None, state=None, expected=None):
    try:
        return _plan(directory, actor, action, fields or {}, authorization or {}, catalog, state, expected)
    except (ValueError, OSError) as error:
        return dict(ok=False, error=str(error))


def _plan(directory, actor, action, fields, auth, catalog, state, expected):
    if not isinstance(directory, str) or not directory:
        raise ValueError("Open a project before managing chats.")
    if not chat_folders.valid(actor, chat_folders.CHAT_ID):
        raise ValueError("The acting conversation is unavailable.")
    try:
        ledger = ownership(directory)
    except (ValueError, OSError):
        raise ValueError("Could not verify chat ownership.") from None

    def owned(kind, row):
        return _owns(ledger[kind + "s"].get(row["id"]), actor, row.get("createdAt"))

    def grant(key, identity):
        values = auth.get(key)
        return isinstance(values, list) and identity in values

    quote = auth.get("userQuote") if isinstance(auth.get("userQuote"), str) else ""
    if action == "create_chat":
        if auth.get("createChatAuthorized") is not True or not quote.strip():
            raise ValueError("create_chat requires an explicit user request for a global history chat, verified by the engine. It cannot create or replace a subagent; use native subagent controls or explain the limitation.")
        return dict(ok=True)
    kind = fields.get("kind") if action == "move_chat_item" else "folder" if action in FOLDER_ACTIONS else "chat"
    if action == "move_chat_item" and kind not in ("chat", "folder"):
        raise ValueError('Pass kind as "chat" or "folder".')
    if catalog is None:
        catalog = chat_catalog.catalog(directory)
    if not catalog.get("ok"):
        raise ValueError(catalog.get("error") or catalog.get("errorKey") or "Could not load chats.")
    chats = catalog["chats"]
    folders = (catalog if state is None else state)["folders"]
    by_folder = {f["id"]: f for f in folders}
    by_chat = {r["id"]: r for r in chats}
    clarified = auth.get("clarifiedFolderId") or ""
    named = set(quotes.folder_targets(folders, quote, action, clarified)) if quote else set()
    if clarified and clarified not in named:
        raise ValueError(CLARIFY)

    def allow_folder(row):
        if row and not (action != "delete_chat_folder" and owned("folder", row) or row["id"] in named):
            raise ValueError(FOLDER)

    def allow_chat(row):
        if not owned("chat", row) and not grant("chatIds", row["id"]):
            raise ValueError(TAG)

    def parent():
        value = fields.get("parent")
        return "" if value in ("", None) else resolve("folder", folders, value, clarified)["id"]

    if action == "list_chats":
        if auth.get("delegationContacts") is True:
            contacts = [dict(id=r["id"], identifier=r.get("identifier", ""), ownedByCaller=owned("chat", r))
                        for r in chats if grant("heldChatIds", r["id"]) or owned("chat", r)]
            return dict(ok=True, result=dict(ok=True, chats=contacts))
        result = dict(ok=True, chats=[dict(r, ownedByCaller=owned("chat", r)) for r in chats[:1000]],
                      folders=[dict(f, ownedByCaller=owned("folder", f)) for f in folders[:500]])
        if len(chats) > 1000 or len(folders) > 500:
            result["truncated"] = True
        return dict(ok=True, result=result)
    if action == "create_chat_folder":
        parent_id = parent()
        if clarified and parent_id != clarified:
            raise ValueError(CLARIFY)
        allow_folder(by_folder.get(parent_id))
        return dict(ok=True, parentId=parent_id)
    if action not in CHAT_ACTIONS | FOLDER_ACTIONS | {"move_chat_item"}:
        raise ValueError("Unknown chat action.")
    key = "item" if action == "move_chat_item" else kind
    row = resolve(kind, chats if kind == "chat" else folders, fields.get(key), clarified)
    id = row["id"]
    if expected and (id != expected["id"] or row.get("createdAt") != expected.get("createdAt")):
        raise ValueError("The folder is no longer available." if kind == "folder" else "The target conversation changed. Refresh the chat list.")
    tagged = grant("chatIds", id)
    if kind == "chat":
        if id.startswith("subchat-"):
            raise ValueError("Subagent conversations belong to their parent chat.")
        if action == "delete_chat" and id == actor:
            raise ValueError("This chat cannot delete itself.")
        if action == "read_chat_messages":
            creator = (ledger["chats"].get(actor) or {}).get("creatorChatId")
            if not owned(kind, row) and not (grant("readChatIds", id) and (creator != id or tagged)):
                raise ValueError("Ask the user for transcript access with @name:read.")
        elif action != "write_chat_message" or not grant("messageChatIds", id):
            allow_chat(row)
        if action == "write_chat_message" and id == actor:
            raise ValueError("Use the current conversation to address its user.")
        if action == "delete_chat":
            names = quotes.deletion_objects(quote, "chat", folders, chats)
            aliases = [obj[1:].removesuffix(":read") for obj in names if obj.startswith("@")]
            if not tagged or not any(alias[5:] == id if alias.startswith("chat:") else matches("chat", chats, alias, id)
                                     for alias in aliases):
                raise ValueError("Pass the user’s whole deletion request as user_quote, including this chat’s explicit @ tag.")
    else:
        if clarified and action != "move_chat_item" and id != clarified:
            raise ValueError(CLARIFY)
        allow_folder(row)
        if action == "delete_chat_folder":
            for obj in quotes.deletion_objects(quote, "folder", folders, chats):
                exact = re.fullmatch(r"(.*?)\s+\((?:id[:\s]+)?(folder-[a-f0-9]{16})\)", obj, flags=re.I)
                if (exact and exact[2] == id and quotes.name_key(exact[1]) == quotes.name_key(row["name"])
                        or not exact and matches("folder", folders, obj, id, clarified)):
                    break
            else:
                raise ValueError("Ask the user to request deletion of this folder by name, or to identify it by id when clarifying.")
    result = dict(ok=True, target=row, tagged=tagged)
    if action != "move_chat_item":
        return result
    parent_id = parent()
    if expected and parent_id != expected.get("parentId"):
        raise ValueError("The containing folder is no longer available.")
    placements = (catalog if state is None else state).get("placements")
    if placements is None:
        placements = {r["id"]: r.get("folderId", "") for r in chats}
    source = row.get("parentId") if kind == "folder" else placements.get(id)
    for identity in filter(None, (source, parent_id)):
        if identity not in by_folder:
            raise ValueError("The containing folder is no longer available.")
        allow_folder(by_folder[identity])
    subtree = set()
    if kind == "folder":
        links = {}
        for f in folders:
            links.setdefault(f.get("parentId"), []).append(f["id"])
        queue = [id]
        while queue:
            identity = queue.pop()
            if identity not in subtree:
                subtree.add(identity)
                queue.extend(links.get(identity, ()))
        for identity in subtree:
            allow_folder(by_folder[identity])
        for identity, placement in placements.items():
            if placement in subtree:
                if identity not in by_chat:
                    raise ValueError("Could not verify a chat inside the folder.")
                allow_chat(by_chat[identity])
    if clarified and clarified not in subtree and clarified not in (source, parent_id):
        raise ValueError(CLARIFY)
    return dict(result, parentId=parent_id)


def target(kind, rows, query=None, clarified=""):
    try:
        return {"ok": True, kind: resolve(kind, rows, query, clarified)}
    except ValueError as error:
        return dict(ok=False, error=str(error))


def selection_error(catalog=None, model=None, effort=None):
    if not isinstance(catalog, dict) or not catalog.get("ok") or not isinstance(catalog.get("models"), list):
        return "Could not load models for that provider."
    item = next((m for m in catalog["models"] if isinstance(m, dict) and m.get("id") == model), None)
    if not item:
        return "Unknown model for that provider."
    efforts = item.get("efforts")
    if not isinstance(efforts, list):
        efforts = catalog.get("efforts")
    if isinstance(efforts, list) and efforts:
        return "" if isinstance(effort, str) and effort in efforts else "Unknown reasoning effort for that model."
    return "" if effort == "" else "This model does not use a reasoning effort. Pass an empty effort."
