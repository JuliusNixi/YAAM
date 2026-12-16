import json
from pathlib import Path

ASK_TOOL = "YAAM_ask_user"
PRINT_TOOL = "YAAM_print"
LEGACY_ASK_TOOL = "ask_user"
SCREENSHOT_TOOL = "YAAM_screenshot"
KEYS_TOOL = "YAAM_send_keys"
MOUSE_TOOL = "YAAM_mouse"
BROWSER_TOOL = "YAAM_browser"
PDF_TOOL = "YAAM_to_pdf"
AUDIO_TOOL = "YAAM_audio_to_text"
SPAWN_TOOL = "YAAM_spawn_process"
WHITEBOARD_TOOL = "YAAM_whiteboard"
STUDY_DOCS_TOOL = "YAAM_help_studying_docs"
RDP_SERVER = "YAAM_RDP_client"
RDP_MCP = {"kind": "mcp", "server": RDP_SERVER, "name": RDP_SERVER}
MCP_CATALOG = json.loads(Path(__file__).with_name("mcp_catalog.json").read_text(encoding="utf-8"))
BUILTIN_MCPS = [{key: item[key] for key in ("kind", "name", "server")} for item in MCP_CATALOG["builtin"]]


def canonicalize_mcp(item):
    if not isinstance(item, dict):
        return None
    server = str(item.get("server") or "").strip()
    name = str(item.get("name") or "").strip()
    if server == "YAAM_chat_messages" and name == "send_chat_message":
        server = "YAAM_send_chat_message_sys"
    if name == LEGACY_ASK_TOOL and server in ("", "YAAM"):
        name = ASK_TOOL
        server = "YAAM"
    if not server or not name:
        return None
    return {"kind": "mcp", "server": server, "name": name}


def mcps_from_kb_refs(refs):
    mcps = []
    if not isinstance(refs, list):
        return mcps
    seen = set()
    for item in refs:
        if not isinstance(item, dict):
            continue
        kind = item.get("kind") or ("mcp" if item.get("server") else "")
        chosen = []
        if kind == "mcp":
            chosen = [item]
        elif kind == "folder" and (item.get("path") or item.get("name")) == "MCP":
            # A saved folder selection predating the optional desktop must not grant RDP.
            chosen = [item for item in BUILTIN_MCPS if item != RDP_MCP]
        for mcp in chosen:
            canon = canonicalize_mcp(mcp)
            if not canon:
                continue
            key = f"{canon['server']}/{canon['name']}"
            if key in seen:
                continue
            seen.add(key)
            mcps.append(canon)
    return mcps
