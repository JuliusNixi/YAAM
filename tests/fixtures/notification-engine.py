"""Real notification MCP/HTTP/engine pipe for the isolated Electron tests."""
import asyncio
import json
import os
from pathlib import Path
import sys
from engine.chat_interactions import ChatInteractions
from engine.chat_isolation import chat_isolation
from engine.chat_scope import build_chat_scope
from engine.notification_mcp import notification_scope, create_server

config = json.loads(sys.stdin.readline())
def send(event):
    print(json.dumps(event, ensure_ascii=False), flush=True)
interactions = ChatInteractions(sys.stdin, send)
scope = build_chat_scope({'conversationId': config['chat']}, Path(config['root']))
with chat_isolation(scope), notification_scope(config['chat'], interactions.request_manage) as bridge:
    os.environ.update(bridge.spec()['env'])
    server = create_server()
    send({"type": "ready"})
    while True:
        command = interactions.messages.get(timeout=30)
        if command.get('type') == 'finish':
            break
        result = asyncio.run(server.call_tool('send_notification', {'body': command['body']}))
        send({'type': 'notification_result', 'key': command['key'],
              'result': result.model_dump(mode='json', by_alias=True)})
interactions.close()
