"""Build portable inline source citations without loading or storing source contents."""
import html
import os
import re
from typing import Literal, NotRequired, TypedDict
from urllib.parse import urlsplit

SERVER = "YAAM_references_sys"
TOOLS = ("cite_sources",)
HINT = (
    "[YAAM references] Before finishing EVERY chat reply you MUST call YAAM_references_sys.cite_sources "
    "with the complete list of sources actually used. Even for a greeting or a reply based entirely "
    "on your own knowledge, call cite_sources(sources=[]). Each call replaces this reply's declaration. "
    "Copy each returned Markdown citation verbatim, outside code, immediately after the "
    "punctuation of each sentence or passage it supports. Reuse its marker wherever needed and "
    "place multiple markers together if several sources support the same statement. Cite original "
    "file paths, selected KB documents, the server/tool of a consulted MCP, or the exact HTTP(S) "
    "page consulted online. Use a short recognizable source label. Omit citations for unsourced "
    "statements and never invent a source or cite a tool merely because it was available."
)
CONTROL = re.compile(r"[\x00-\x1f\x7f-\x9f]")
Kind = Literal["web", "file", "kb", "mcp"]
MISSING_CALL = "The provider finished without declaring its sources through YAAM_references_sys."
MISSING_MARKER = "Inline citations must match the declared sources and follow the text they support."


class Source(TypedDict):
    kind: Kind
    source: str
    label: NotRequired[str]


def citation(kind: Kind, source: str, label: str = "") -> str:
    if not source or len(source) > 16384 or source != source.strip() or CONTROL.search(source):
        raise ValueError("Provide the original single-line source location.")
    target = source
    if kind == "web":
        url = urlsplit(source)
        if (url.scheme not in ("http", "https") or not url.hostname or url.username is not None
                or re.search(r'[\s\\<>"]|%(?![0-9a-f]{2})|%(?:0[0-9a-f]|1[0-9a-f]|7f)', source, re.I)):
            raise ValueError("Provide the HTTP(S) address of the page consulted.")
        # Accessing port also validates an explicit port in the URL.
        _ = url.port
        default_label = url.hostname.removeprefix("www.")
    elif kind in ("file", "kb"):
        absolute = re.match(r"^(?:/(?!/)|[a-zA-Z]:[\\/])", source)
        kb_relative = kind == "kb" and source.startswith("kb/") and ".." not in re.split(r"[/\\]", source)
        if not (absolute or kb_relative):
            raise ValueError("Use the original absolute path, or kb/path for a selected KB document.")
        default_label = re.split(r"[/\\]", source.rstrip("/\\"))[-1] or source
    elif kind == "mcp":
        if not re.fullmatch(r"[a-zA-Z0-9_.-]+/[a-zA-Z0-9_.-]+", source):
            raise ValueError("Identify the consulted MCP as server/tool.")
        target = "mcp:" + source
        default_label = source
    else:
        raise ValueError("Choose web, file, kb or mcp.")
    if len(label) > 160 or CONTROL.search(label):
        raise ValueError("Use a single-line source label of at most 160 characters.")
    visible = html.escape(label.strip() or default_label, quote=False)
    for char in "\\[]":
        visible = visible.replace(char, f"&#{ord(char)};")
    return f'[{visible}](<{html.escape(target, quote=False)}> "yaam-source:{kind}")'


def declare(sources):
    if not isinstance(sources, list):
        raise ValueError("Provide the complete list of sources, or [] if none were used.")
    markers = {}
    for item in sources:
        if (not isinstance(item, dict) or set(item) - {"kind", "source", "label"}
                or not all(isinstance(item.get(key), str) for key in ("kind", "source"))
                or not isinstance(item.get("label", ""), str)):
            raise ValueError("Each source requires kind and source, with an optional label.")
        markers[citation(**item)] = None
    return {"citations": list(markers)}


class ReplyReferences:
    """The host receipt belongs to one public reply, across its native continuations."""

    def __init__(self):
        self.edited_answer = None
        self.reset()

    def reset(self):
        self.markers = None
        self.reminded = False

    def record(self, sources):
        result = declare(sources)
        self.markers = tuple(result["citations"])
        return result

    def problem(self, result, earlier=None):
        if result.get("code") != 0 or result.get("cancelled"):
            return ""
        markers = self.markers
        if markers is None:
            return MISSING_CALL
        from engine.transcript import answer_text, literal_at
        answer = self.edited_answer() if self.edited_answer else None
        if answer is None:
            turns = [turn for turn in (earlier, result) if turn]
            if not markers and not any("yaam-source:" in (turn.get("output") or turn.get("contextAnswer")
                                                          or turn.get("stdout") or "") for turn in turns):
                return ""
            answer = "\n\n".join(turn.get("output") or turn.get("contextAnswer") or answer_text(turn.get("stdout", ""))
                                 for turn in turns)
        if "yaam-source:" not in answer:
            return MISSING_MARKER if markers else ""
        declared = set(markers)
        seen = set()
        # Match complete Markdown references only. A copy in a code example or in
        # the tool transcript is not a displayed citation.
        pos = 0
        while match := _LITERAL_START.search(answer, pos):
            start = match.start()
            part = literal_at(answer, start)
            if part:
                pos = part["end"]
                if part["kind"] == "reference":
                    marker = answer[start:pos]
                    if _CITATION_END.search(marker):
                        before = answer[answer.rfind("\n", 0, start) + 1:start]
                        if marker not in declared or not _BLOCK_PREFIX.sub("", before).strip():
                            return MISSING_MARKER
                        seen.add(marker)
            else:
                pos = start + (2 if answer[start:start + 2] == "\\[" else 1)
        return "" if seen == declared else MISSING_MARKER


_LITERAL_START = re.compile(r"^[ \t]|[![$\x60~\\]|\ue200", re.M)
_CITATION_END = re.compile(r' "yaam-source:(?:web|file|kb|mcp)"\)$')
_BLOCK_PREFIX = re.compile(r"^[\s>|]*(?:(?:[-+*#]+|\d+[.)])\s*)?")


def create_server():
    from mcp.server import MCPServer
    from mcp_types import CallToolResult, TextContent, ToolAnnotations
    from engine.manage_chat_mcp import URL_ENV, request_manage
    from engine.native_mcp_routing import guard_server

    server = MCPServer(SERVER, instructions=HINT)

    @server.tool(annotations=ToolAnnotations(read_only_hint=True, destructive_hint=False,
                                             idempotent_hint=True, open_world_hint=False))
    def cite_sources(sources: list[Source]) -> CallToolResult:
        """Declare the sources of this reply. Mandatory even when the list is empty.

        Args:
            sources: Each entry has kind (web/file/kb/mcp), source (HTTP(S) URL, original
                absolute path, kb/path, or server/tool), and an optional short display label.
        """
        try:
            result = request_manage("__cite_sources", sources=sources) if os.environ.get(URL_ENV) else declare(sources)
            text = "\n".join(result["citations"]) or "No sources declared for this reply."
            return CallToolResult(content=[TextContent(type="text", text=text)], structured_content=result)
        except (ValueError, OSError) as error:
            return CallToolResult(content=[TextContent(type="text", text=str(error))], is_error=True)

    return guard_server(server)


if __name__ == "__main__":
    create_server().run()
