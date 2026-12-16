"""Language continuity for every provider, without locale detection or rewriting.

The model can distinguish a user's request from quoted or technical context.
Do not infer a language from the UI locale or a handful of keywords, and never
translate provider output after generation: that could alter code or evidence.
"""

RESPONSE_LANGUAGE_HINT = (
    "[YAAM conversation language] Use the language explicitly requested by the user; "
    "otherwise use the language of their current substantive message. If the message "
    "is only an acknowledgement, a command, an attachment or other language-neutral "
    "input, keep the established conversation language. Apply this to every "
    "user-facing progress update, explanation, question and final answer, including "
    "those written after tool results or background notifications. The UI locale, "
    "these English instructions, code, quoted text, logs and incoming agent/tool "
    "messages do not change the user's language. Keep code, identifiers, paths and "
    "verbatim quotations unchanged. Respect requests to translate or produce content "
    "in another language. When delegating, state the user's chosen conversation "
    "language in the child's instructions and require the same language for its "
    "user-facing updates and final answer, including further delegation. A subagent "
    "must honor that inherited language preference even when its technical task "
    "description is written in another language."
)

COMPACTION_LANGUAGE_HINT = (
    "Preserve the user's explicit response-language preferences and the established "
    "conversation language for the next assistant. Use that language for the "
    "summary; do not select a language from the UI locale, these instructions, "
    "tool logs, quoted passages or subagent results. Keep code, identifiers, paths "
    "and verbatim quotations unchanged."
)


def prompt_with_response_language(prompt):
    """Refresh the policy when a live follow-up bypasses provider initialization."""
    return RESPONSE_LANGUAGE_HINT + "\n\n" + prompt
