import json
import os
import sys
import threading

from engine.i18n import ui_catalog, translate

PAGE = """<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>YAAM</title>
  <style>
    :root {
      color-scheme: light dark;
      --b1: #ffffff;
      --b2: #f2f2f2;
      --bc: #1f2937;
      --muted: color-mix(in oklab, var(--bc) 60%, transparent);
      --line: color-mix(in oklab, var(--bc) 18%, transparent);
      --fill: color-mix(in oklab, var(--bc) 6%, transparent);
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --b1: #1d232a;
        --b2: #191e24;
        --bc: #a6adbb;
      }
    }
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      min-height: 100%;
      background: var(--b1);
      color: var(--bc);
      font: 15px/1.45 ui-sans-serif, system-ui, -apple-system, sans-serif;
      user-select: none;
    }
    main {
      display: flex;
      flex-direction: column;
      min-height: 100vh;
      padding: 1.5rem 1.4rem 1.25rem;
      gap: 0.85rem;
    }
    h1 {
      margin: 0;
      font-size: 1.05rem;
      font-weight: 600;
    }
    .question {
      margin: 0;
      white-space: pre-wrap;
      user-select: text;
      -webkit-user-select: text;
    }
    .options {
      display: flex;
      flex-direction: column;
      gap: 0.45rem;
      flex: 0 1 auto;
      min-height: 0;
      max-height: min(42vh, 16rem);
      overflow-y: auto;
      overscroll-behavior: contain;
      padding-right: 0.2rem;
    }
    .options:empty {
      display: none;
    }
    button {
      appearance: none;
      border: 0;
      background: transparent;
      color: inherit;
      font: inherit;
      text-align: left;
      cursor: pointer;
      padding: 0.55rem 0.15rem;
      border-radius: 0.4rem;
      transition: filter 180ms ease, transform 180ms ease;
    }
    button:hover {
      transform: translateY(-1px);
      filter: drop-shadow(0 6px 6px color-mix(in oklab, currentColor 32%, transparent))
        drop-shadow(0 14px 18px rgb(0 0 0 / 0.4));
    }
    @media (prefers-color-scheme: dark) {
      button:hover {
        filter: drop-shadow(0 3px 2px rgb(255 255 255 / 0.28))
          drop-shadow(0 10px 14px rgb(255 255 255 / 0.22))
          drop-shadow(0 18px 28px rgb(0 0 0 / 0.85));
      }
    }
    .option {
      padding: 0.65rem 0.8rem;
      background: var(--fill);
      border: 1px solid var(--line);
    }
    label {
      font-size: 0.85rem;
      font-weight: 500;
    }
    textarea {
      width: 100%;
      min-height: 7rem;
      resize: vertical;
      padding: 0.7rem 0.8rem;
      border-radius: 0.5rem;
      border: 1px solid var(--line);
      background: var(--b2);
      color: var(--bc);
      font: inherit;
      user-select: text;
      -webkit-user-select: text;
    }
    textarea:focus {
      outline: 2px solid color-mix(in oklab, var(--bc) 35%, transparent);
      outline-offset: 1px;
    }
    .send-wrap {
      display: flex;
      justify-content: center;
      margin-top: auto;
      padding-top: 0.5rem;
    }
    .send {
      font-weight: 500;
      text-align: center;
      padding: 0.45rem 1rem;
    }
  </style>
</head>
<body>
  <main>
    <h1>YAAM</h1>
    <p class="question" id="question"></p>
    <div class="options" id="options"></div>
    <label for="free" id="free-label"></label>
    <textarea id="free" spellcheck="false"></textarea>
    <div class="send-wrap">
      <button type="button" class="send" id="send"></button>
    </div>
  </main>
  <script>
    const payload = __PAYLOAD__;
    const question = document.getElementById("question");
    const options = document.getElementById("options");
    const free = document.getElementById("free");
    document.documentElement.lang = payload.language;
    question.textContent = payload.question || "";
    document.getElementById("free-label").textContent =
      payload.free_reply_label;
    document.getElementById("send").textContent = payload.send_label;
    let sent = false;
    function submit(text) {
      if (sent) return;
      sent = true;
      document.querySelectorAll("button").forEach((btn) => {
        btn.disabled = true;
      });
      window.pywebview.api.submit(text);
    }
    (payload.options || []).forEach((text) => {
      if (!text) return;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "option";
      btn.textContent = text;
      btn.addEventListener("click", () => submit(text));
      options.append(btn);
    });
    function sendFree() {
      const text = free.value.trim();
      if (!text) return;
      submit(text);
    }
    document.getElementById("send").addEventListener("click", sendFree);
    document.addEventListener("keydown", (event) => {
      if ((event.metaKey || event.ctrlKey) && event.key === "Enter") sendFree();
    });
  </script>
</body>
</html>
"""

# The information-only Print window uses the same visual tokens and controls.
DIALOG_STYLE = PAGE.split("<style>", 1)[1].split("</style>", 1)[0]


_sent = threading.Event()


def _finish(answer):
    if _sent.is_set():
        return
    _sent.set()
    text = answer.strip() if isinstance(answer, str) else ""
    try:
        sys.stdout.write(json.dumps({"answer": text or None}) + "\n")
        sys.stdout.flush()
    except Exception:
        pass
    os._exit(0 if text else 1)


class _Api:
    def submit(self, text):
        _finish(str(text or ""))


def _ui_label(value, fallback):
    text = str(value).strip() if isinstance(value, str) else ""
    text = " ".join(text.split())
    return text[:80] if text else fallback


def run_dialog(question, options, free_reply_label=None, send_label=None):
    try:
        import webview
    except ImportError as error:
        raise SystemExit(
            "Python package pywebview is required. Install with: pip install pywebview"
        ) from error

    question = question if isinstance(question, str) else str(question or "")
    clean = []
    if isinstance(options, list):
        for item in options:
            text = str(item).strip() if item is not None else ""
            if text:
                clean.append(text[:400])
            if len(clean) >= 100:
                break
    catalog = ui_catalog()
    payload = json.dumps(
        {
            "question": question,
            "options": clean,
            "language": catalog["language"],
            "free_reply_label": _ui_label(free_reply_label, translate("Free reply", catalog=catalog)),
            "send_label": _ui_label(send_label, translate("Send", catalog=catalog)),
        }
    ).replace("<", "\\u003c")
    page = PAGE.replace("__PAYLOAD__", payload)
    window = webview.create_window(
        "YAAM",
        html=page,
        js_api=_Api(),
        width=520,
        height=560,
        min_size=(420, 360),
        text_select=True,
        easy_drag=False,
    )
    window.events.closed += lambda: _finish(None)
    webview.start()
    return None


def main(argv=None):
    raw = sys.stdin.read() if not argv else None
    data = {}
    if raw:
        try:
            data = json.loads(raw)
        except json.JSONDecodeError:
            data = {"question": raw}
    elif argv:
        data = {"question": " ".join(argv)}
    answer = run_dialog(
        data.get("question") or "",
        data.get("options") or [],
        data.get("free_reply_label"),
        data.get("send_label"),
    )
    json.dump({"answer": answer}, sys.stdout)
    sys.stdout.write("\n")
    return 0 if answer else 1


if __name__ == "__main__":
    raise SystemExit(main())
