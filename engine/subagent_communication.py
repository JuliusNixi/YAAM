"""Shared distinction between user-history chats and native task subagents."""

BOUNDARY = (
    "The explicit @ tag requirement applies only to separate user-created chats "
    "in the history (identified by a unique colored word). "
    "A parent's communication with its own direct subagents does not require an @ tag, "
    "a known chat contact or additional user authorization. Children never send "
    "messages to their parent: they report results or missing information in their "
    "ordinary output, and YAAM notifies the parent. Children cannot create other "
    "subagents or contact siblings; other chats require explicit @ authorization. "
    "These subagents belong to the current task even when YAAM displays them in separate views. "
)

REPLY = (
    "Use the provider's supported native subagent tools for messages, follow-ups, "
    "waiting and results, with the exact native agent/task ID. Pass this distinction "
    "to children. YAAM displays each child's ordinary final response in its own "
    "subagent view: to greet or answer the user there, the child returns normal "
    "final text after completing the requested work (including any requested wait). "
    "Do not require a separate chat ID or contact entry for that response. "
    "send_chat_message is for a different user-history chat; it does not route "
    "parent/subagent messages. An empty contact list does not block native subagent "
    "communication or final responses. If a native session has ended or lacks a "
    "messaging tool, explain that capability limit instead of requesting an @ tag. "
)

HINT = BOUNDARY + REPLY
