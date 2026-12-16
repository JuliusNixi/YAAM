"""Read the native definition and invocation formats published by AGY."""


def definition_name(arguments):
    return arguments.get("Name", arguments.get("name"))


def specifications(arguments):
    if not isinstance(arguments, dict):
        return []
    if "TypeName" in arguments:
        return [] if "Subagents" in arguments or "subagents" in arguments else [arguments]
    specs = arguments.get("Subagents", arguments.get("subagents"))
    return specs if isinstance(specs, list) else []


def scoped_checkpoint(text, snapshot, root):
    from engine.chat_scope import build_chat_scope
    from engine.conversation_isolation_mcp import prompt_with_chat_scope
    scope = build_chat_scope({"conversationId": snapshot["childChatId"]}, root)
    return prompt_with_chat_scope(text, scope)
