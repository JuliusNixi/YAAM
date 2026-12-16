"""Canonical rendering service, shared by Electron and Python windows.

The existing Markdown/KaTeX grammar is evaluated in a private QuickJS VM owned
by Python. Browser processes receive HTML, never a second copy of the parser.
The VM has no filesystem, network, subprocess or browser API.
"""
from __future__ import annotations

import json
import re
import threading
import xml.etree.ElementTree as ET
from pathlib import Path
from urllib.parse import quote

from engine.paths import ENGINE_ROOT
from engine.transcript import parse_transcript

_local = threading.local()
MAX_SOURCE = 8 * 1024 * 1024
# Additional modules shipped separately from Highlight.js's common build.
HIGHLIGHT_MODULES = (
    "ada", "armasm", "avrasm", "dart", "delphi", "erlang", "fortran", "fsharp",
    "haskell", "julia", "latex", "lisp", "mipsasm", "ocaml", "powershell", "prolog", "scala", "verilog", "x86asm",
)


def preview_svg(source):
    if not isinstance(source, str) or len(source) > 512000 or re.search(r"<!DOCTYPE|<!ENTITY", source, re.I):
        return None
    try:
        root = ET.fromstring(source)
        namespace = "http://www.w3.org/2000/svg"
        if root.tag not in ("svg", "{" + namespace + "}svg"):
            return None
        if root.tag == "svg":
            root.set("xmlns", namespace)
        title = next(("".join(node.itertext()).strip()[:300] for node in root.iter()
                      if node.tag in ("title", "{" + namespace + "}title")), "")
        return {"src": "data:image/svg+xml;charset=utf-8," + quote(ET.tostring(root, encoding="unicode")), "title": title}
    except (ValueError, ET.ParseError):
        return None


class Renderer:
    def __init__(self):
        import quickjs
        self.vm = quickjs.Context()
        self.vm.set_memory_limit(192 * 1024 * 1024)
        self.vm.set_max_stack_size(2 * 1024 * 1024)
        self.vm.add_callable("YAAMPreviewSvg", lambda source: json.dumps(preview_svg(source)))
        # quickjs passes callback strings through a NUL-terminated C string.
        # PDF/binary tool output can contain U+0000: handing the transcript
        # across directly silently loses the rest, including the final answer.
        # JSON escapes that character without changing text or quote offsets.
        self.vm.add_callable("_YAAMParseTranscriptJSON", lambda source, ranges=False, timeline=False: json.dumps(
            parse_transcript(json.loads(source), source_ranges=bool(ranges), timeline=bool(timeline))))
        self.vm.eval("function YAAMParseTranscript(source, ranges, timeline) { "
                     "return _YAAMParseTranscriptJSON(JSON.stringify(source), ranges, timeline); }")
        from engine.subagent_activity import activity_summary
        self.vm.add_callable("YAAMSubagentActivity", activity_summary)
        self.vm.eval("var window = globalThis; var console = {log(){}, warn(){}, error(){}}; var labels = {}; function t(key) { return labels[key] || key; }; Object.hasOwn ||= (o,k) => Object.prototype.hasOwnProperty.call(o,k);")
        self.vm.eval("Array.prototype.findLastIndex ||= function(test) { for (let i=this.length-1;i>=0;i--) if(test(this[i],i,this)) return i; return -1; };")
        highlight_assets = ENGINE_ROOT / "node_modules/@highlightjs/cdn-assets"
        for file in [
            ENGINE_ROOT / "src/renderer/vendor/katex/katex.min.js",
            highlight_assets / "highlight.min.js",
            *(highlight_assets / "languages" / f"{name}.min.js" for name in HIGHLIGHT_MODULES),
            Path(__file__).with_name("highlight-languages.js"),
            ENGINE_ROOT / "src/shared/i18n-message.js",
            Path(__file__).with_name("markdown.js"),
            Path(__file__).with_name("llm-output.js"),
            # chat-context replaces @ attachment tags with their paths.
            ENGINE_ROOT / "src/renderer/js/chat-mention-matching.js",
            ENGINE_ROOT / "src/renderer/js/chat-context.js",
        ]:
            self.vm.eval(file.read_text(encoding="utf-8"))
        self.vm.eval('''function renderRequest(raw) {
          const p = JSON.parse(raw); labels = p.labels || {};
          const source = String(p.source ?? ""), options = p.options || {};
          let value;
          switch(p.op) {
            case "markdown": value = YAAMMarkdown.render(source, options); break;
            case "output": value = YAAMLlmOutput.formatHtml(source, options); break;
            case "code": value = YAAMMarkdown.highlightCode(source, options.language || "", options.thumbnail === true); break;
            case "svg": value = YAAMMarkdown.previewSvg(source); break;
            case "mermaid": value = YAAMMarkdown.previewMermaid(source); break;
            case "literal": value = YAAMMarkdown.literalAt(source, options.start || 0); break;
            case "links": value = YAAMMarkdown.textLinks(source); break;
            case "fallback": value = YAAMMarkdown.fallbackFile(source); break;
            case "transcript": value = YAAMLlmOutput.parseTranscript(source, options); break;
            case "answer": value = YAAMLlmOutput.answerText(source); break;
            case "attachment_texts": value = p.texts.map((text, index) =>
              YAAMChatContext.withAttachmentPaths(text, p.attachments || [], p.chatTargetsByText?.[index])); break;
            case "chat_context": value = {
              prompt: YAAMChatContext.buildPrompt(p.messages, p.entry || {}, YAAMLlmOutput.answerText,
                p.compaction || null, p.correspondence || []),
              ...(p.typingHints ? YAAMChatContext.typingSnapshot(p.messages, p.entry || {}, YAAMLlmOutput.answerText,
                p.compaction || null, p.correspondence || []) : {}),
              subagentSummaries: YAAMChatContext.collectSubagentSummaries(p.messages, {
                completedOnly: false, answerText: YAAMLlmOutput.answerText,
                parseTranscript: YAAMLlmOutput.parseTranscript, activitySummary: YAAMSubagentActivity,
              }),
            }; break;
            default: throw new Error("Unknown rendering operation");
          }
          return JSON.stringify({ok:true, value});
        }''')
        self.call = self.vm.get("renderRequest")

    def render(self, payload):
        raw = json.dumps(payload, ensure_ascii=True)
        limit = 48 * 1024 * 1024 if payload.get("op") == "chat_context" else MAX_SOURCE * 2
        if len(raw) > limit:
            raise ValueError("Rendering input too large")
        return json.loads(self.call(raw))


def render_content(payload):
    if isinstance(payload, dict) and payload.get("op") == "transcript" and isinstance(payload.get("source"), str):
        options = payload.get("options") or {}
        if isinstance(options, dict):
            if len(json.dumps(payload, ensure_ascii=True)) > MAX_SOURCE * 2:
                raise ValueError("Rendering input too large")
            chunks = parse_transcript(payload["source"], source_ranges=options.get("sourceRanges") is True,
                                      timeline=options.get("timeline") is True)
            if options.get("afterActivity") is True and isinstance(chunks, list):
                # A context estimate needs only the answer following the last tool or thought.
                for index in range(len(chunks) - 1, -1, -1):
                    if chunks[index]["type"] != "md":
                        return {"ok": True, "value": chunks[index + 1:]}
            return {"ok": True, "value": chunks}
    if isinstance(payload, dict) and payload.get("op") == "subagent_activity":
        from engine.subagent_activity import activity_summary

        source = payload.get("source", "")
        if not isinstance(source, str) or len(source) > MAX_SOURCE:
            raise ValueError("Invalid subagent activity transcript")
        return {"ok": True, "value": activity_summary(source)}
    if isinstance(payload, dict) and payload.get("op") == "normalize_subagents":
        from engine.subagents import normalize_subagents

        source = payload.get("source", "")
        if not isinstance(source, str) or len(source) > MAX_SOURCE:
            raise ValueError("Invalid subagent records")
        return {"ok": True, "value": normalize_subagents(json.loads(source))}
    if not hasattr(_local, "renderer"):
        _local.renderer = Renderer()
    return _local.renderer.render(payload)


def render_markdown(source, **options):
    return render_content({"op": "markdown", "source": source, "options": options})["value"]


def render_output(source, **options):
    return render_content({"op": "output", "source": source, "options": options, "labels": options.pop("labels", {})})["value"]
