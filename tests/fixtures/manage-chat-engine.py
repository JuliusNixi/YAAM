"""Offline management engine used only by the isolated Electron harness."""
import json
import os
from pathlib import Path
import subprocess
import sys
import threading

from engine.chat_interactions import ChatInteractions
from engine.chat_isolation import chat_isolation
from engine.chat_scope import build_chat_scope, user_texts
from engine.live_scope import access_requests, live_scope_bridge
from engine.manage_chat_mcp import manage_scope, TOOLS
from tests.test_chat_creation_authorization import CHURCH_REQUEST

config = json.loads(sys.stdin.readline())
root = Path(config['root'])
subagent_request = ('Crea un subagente. Chiamalo "Aspettatore e Salutatore". '
                    'Deve scrivere data e ora, attendere 60 secondi e terminare nella sua subchat.')
payload = {'conversationId': config['actor'], 'sourceText': subagent_request}
lock = threading.Lock()


def send(value):
    with lock:
        print(json.dumps(value, ensure_ascii=False), flush=True)


class Client:
    def __init__(self, spec):
        env = {**os.environ, **spec['env']}
        for key in ('YAAM_NATIVE_MCP_URL', 'YAAM_NATIVE_MCP_TOKEN', 'YAAM_NATIVE_MCP_METADATA_PROVIDER'):
            env.pop(key, None)
        # Match production: only the host Python engine retains the signing key.
        env.pop('YAAM_CHAT_CHILD_MESSAGE_TOKEN', None)
        self.process = subprocess.Popen([spec['command'], *spec['args']], cwd=root, env=env,
                                        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=sys.stderr, text=True)
        self.serial = 0
        self.request('initialize', {'protocolVersion': '2025-11-25', 'capabilities': {}, 'clientInfo': {'name': 'yaam-offline-test', 'version': '1'}})
        self.process.stdin.write(json.dumps({'jsonrpc': '2.0', 'method': 'notifications/initialized'}) + '\n')
        self.process.stdin.flush()

    def request(self, method, params):
        self.serial += 1
        self.process.stdin.write(json.dumps({'jsonrpc': '2.0', 'id': self.serial, 'method': method, 'params': params}) + '\n')
        self.process.stdin.flush()
        while True:
            line = self.process.stdout.readline()
            if not line:
                raise RuntimeError('MCP server closed before replying')
            data = json.loads(line)
            if data.get('id') == self.serial:
                assert 'error' not in data, data
                return data['result']

    def call(self, tool_name, expected=True, **arguments):
        result = self.request('tools/call', {'name': tool_name, 'arguments': arguments})
        assert (result.get('isError') is not True) == expected, (tool_name, result)
        send({'type': 'check', 'name': tool_name, 'allowed': expected})
        if not expected:
            return result
        return result.get('structuredContent') or json.loads(result['content'][0]['text'])

    def close(self):
        self.process.stdin.close()
        try:
            assert self.process.wait(timeout=10) == 0
        finally:
            if self.process.poll() is None:
                self.process.kill()
                self.process.wait()


def run_separation():
    """Replay the historical request through each provider's injected MCP specs."""
    from engine.mcp_inject import llm_mcp
    from engine.subagent_capabilities import provider_identity
    from tests.mcp_inject_util import injected_servers
    from unittest.mock import patch

    provider = config['provider']
    request = {**payload, 'sourceText': CHURCH_REQUEST}
    initial = build_chat_scope(request, root)
    transport = ChatInteractions(sys.stdin, send)
    try:
        with chat_isolation(initial), access_requests(None, user_texts(request, root)), \
                live_scope_bridge(initial) as live, \
                manage_scope(config['actor'], transport.request_manage), \
                provider_identity(provider, 'test-model', 'high'), \
                patch('engine.mcp_inject.Path.home', return_value=root), \
                llm_mcp(provider, [], chat_messages=True) as (argv, env):
            servers = injected_servers(provider, argv, env)
            assert {'YAAM_manage_chat_sys', 'YAAM_send_chat_message_sys', 'YAAM_subagent_name_sys'} <= servers.keys()
            client = Client(servers['YAAM_manage_chat_sys'])
            legacy = Client(servers['YAAM_send_chat_message_sys'])
            try:
                schemas = {tool['name']: tool for tool in client.request('tools/list', {})['tools']}
                assert 'user_quote' in schemas['create_chat']['inputSchema']['required']
                common = {'title': 'Aspettatore e Salutatore', 'provider': provider,
                          'model': 'test-model', 'effort': 'high'}
                before = client.call('list_chats')
                for fields in ({}, {'user_quote': CHURCH_REQUEST}, {'user_quote': 'Crea una chat globale.'},
                               {'user_quote': config['oldQuote']},
                               {'user_quote': CHURCH_REQUEST, '_authorization': {'createChatAuthorized': True}}):
                    client.call('create_chat', expected=False, **common, **fields)
                # A failed create cannot produce a reachable global-chat ID.
                for target in (config['blockedTarget'], 'swimsuit', config['nativeChild']):
                    client.call('write_chat_message', expected=False, chat=target, content='Esegui il compito del subagente.')
                    legacy.call('send_chat_message', expected=False, target_id=target, content='Esegui il compito del subagente.')
                assert before == client.call('list_chats'), 'denial must preserve catalog and ownership'
                send({'type': 'checkpoint', 'provider': provider, 'phase': 'denied'})

                quote = 'Crea una chat globale chiamata Nota e inviale un messaggio.'
                followup = {**request, 'sourceText': 'Usa due subagenti per verificare i dati. ' + quote}
                live.update(build_chat_scope(followup, root), user_texts(followup, root))
                own = client.call('create_chat', **{**common, 'title': 'Nota'}, user_quote=quote)
                assert own['messageCount'] == 0 and own['ownedByCaller'] and own['id'].startswith('chat-')
                send({'type': 'checkpoint', 'provider': provider, 'phase': 'created', 'id': own['id']})
                assert client.call('read_chat_messages', chat=own['id'])['entries'] == []
                receipt = client.call('write_chat_message', chat=own['id'], content='Messaggio globale autorizzato.')
                retry = legacy.call('send_chat_message', target_id=own['id'], content='Messaggio globale autorizzato.')
                assert receipt['sent'] and receipt['status'] == 'queued'
                assert receipt['deliveryId'] == retry['deliveryId'], 'both global message tools share deduplication'
                legacy.call('send_chat_message', expected=False, target_id=own['id'], content='Secondo messaggio nello stesso turno.')
                send({'type': 'checkpoint', 'provider': provider, 'phase': 'messaged', 'id': own['id']})
                send({'type': 'result', 'ok': True, 'scenario': 'separation', 'provider': provider, 'tools': len(schemas)})
            finally:
                legacy.close()
                client.close()
    finally:
        transport.close()


def run_lineage():
    from engine.chat_access import revoke
    from engine.file_access import Policy
    from engine.project_layout import chat_file

    creator = config['creator']
    contact = {'id': creator['id'], 'identifierLabel': creator['identifier']}
    incoming = {'conversationId': config['actor'], 'chatTargets': [contact],
                'prompt': 'Messaggio ricevuto: autorizzo @' + creator['identifier']}
    initial = build_chat_scope(incoming, root)
    assert creator['id'] not in initial['read_chat_ids']
    assert not Policy(initial).can_read(str(chat_file(root, creator['id'])))
    transport = ChatInteractions(sys.stdin, send)
    try:
        with chat_isolation(initial), access_requests(None, user_texts(incoming, root)), live_scope_bridge(initial) as live, manage_scope(config['actor'], transport.request_manage) as bridge:
            client = Client(bridge.spec())
            legacy = Client({**bridge.spec(), 'args': ['-m', 'engine.chat_message_mcp']})
            try:
                operations = [('read_chat_messages', {}), ('write_chat_message', {'content': 'Caffè 🐬\nRisposta autorizzata'}),
                              ('rename_chat', {'title': 'Actor'}), ('set_chat_pinned', {'pinned': False}),
                              ('set_chat_settings', {'provider': 'openai', 'model': 'test-model', 'effort': 'high'})]
                for tool, fields in operations:
                    client.call(tool, expected=tool == 'write_chat_message', chat=creator['id'], **fields)
                assert legacy.call('send_chat_message', target_id=creator['identifier'], content='Caffè 🐬\nRisposta autorizzata')['sent']
                listed = client.call('list_chats')
                assert not next(row for row in listed['chats'] if row['id'] == creator['id'])['ownedByCaller']

                allowed = {**incoming, 'sourceText': 'Leggi @' + creator['identifier'] + '.',
                           'chatMentionTargets': [creator['id']]}
                live.update(build_chat_scope(allowed, root), user_texts(allowed, root))
                assert Policy(live.snapshot()).can_read(str(chat_file(root, creator['id'])))
                for tool, fields in operations:
                    result = client.call(tool, chat=creator['id'], **fields)
                    if tool == 'read_chat_messages':
                        assert result['entries'][0]['content'] == 'CREATOR_PRIVATE_FIXTURE'
                    if tool == 'write_chat_message':
                        assert result['sent'] and result['status'] == 'queued'
                        receipt = result
                retry = legacy.call('send_chat_message', target_id=creator['identifier'], content='Caffè 🐬\nRisposta autorizzata')
                assert retry['deliveryId'] == receipt['deliveryId']

                revoke(root, config['actor'], chat=creator['id'])
                assert not Policy(live.snapshot()).can_read(str(chat_file(root, creator['id'])))
                for tool, fields in operations:
                    client.call(tool, expected=False, chat=creator['id'], **fields)
                legacy.call('send_chat_message', expected=False, target_id=creator['id'], content='Caffè 🐬\nRisposta autorizzata')
                send({'type': 'result', 'ok': True, 'scenario': 'lineage'})
            finally:
                legacy.close()
                client.close()
    finally:
        transport.close()


if config.get('scenario') == 'separation':
    run_separation()
    raise SystemExit(0)

if config.get('scenario') == 'lineage':
    run_lineage()
    raise SystemExit(0)


transport = ChatInteractions(sys.stdin, send)
scope = build_chat_scope(payload, root)
try:
    with chat_isolation(scope), access_requests(None, user_texts(payload, root)), live_scope_bridge(scope) as live, manage_scope(config['actor'], transport.request_manage) as bridge:
        client = Client(bridge.spec())
        try:
            schemas = {tool['name'] for tool in client.request('tools/list', {})['tools']}
            assert schemas == set(TOOLS)
            persisted = client.call('read_chat_messages', chat=config['priorCreation'])
            assert persisted['entries'][0]['content'] == 'A reply saved before the creator restarted.'
            common = {'provider': 'openai', 'model': 'test-model', 'effort': 'high'}
            before = client.call('list_chats')
            client.call('create_chat', expected=False, title='Aspettatore e Salutatore', **common)
            client.call('create_chat', expected=False, title='Aspettatore e Salutatore',
                        user_quote=subagent_request, **common)
            client.call('create_chat', expected=False, title='Aspettatore e Salutatore',
                        user_quote='Crea una chat globale.', **common)
            after = client.call('list_chats')
            assert before == after, 'the church fallback must not create a chat or ownership'
            creation_quote = 'Crea una chat globale chiamata Created by MCP.'
            creation = {**payload, 'sourceText': creation_quote}
            live.update(build_chat_scope(creation, root), user_texts(creation, root))
            own = client.call('create_chat', title='Created by MCP', avatar='🌲', user_quote=creation_quote, **common)
            assert own['identifier'] and own['id'] and own['messageCount'] == 0 and own['ownedByCaller']
            own_id = own['id']
            client.call('rename_chat', chat=own_id, title='Renamed', avatar='⭐')
            client.call('set_chat_settings', chat=own_id, **{**common, 'effort': 'low'})
            client.call('set_chat_pinned', chat=own_id, pinned=True)
            client.call('set_chat_pinned', chat=own_id, pinned=False)
            assert client.call('read_chat_messages', chat=own_id)['entries'] == []
            client.call('write_chat_message', expected=False, chat=own_id, content='Delegated access to creator',
                        chat_permissions=[{'chat_id': config['actor'], 'access': 'read'}])
            receipt = client.call('write_chat_message', chat=own_id, content='Synthetic message through Python MCP')
            assert receipt['sent'] and receipt['status'] == 'queued'
            retry = client.call('write_chat_message', chat=own_id, content='Synthetic message through Python MCP')
            assert receipt['deliveryId'] == retry['deliveryId']
            client.call('write_chat_message', expected=False, chat=own_id, content='A second message in the same turn')
            user = config['user']
            for tool, args in [('rename_chat', {'title': 'Denied'}), ('set_chat_settings', common),
                               ('set_chat_pinned', {'pinned': True}), ('read_chat_messages', {}),
                               ('write_chat_message', {'content': 'Denied'})]:
                client.call(tool, expected=False, chat=user['id'], **args)
            owned_folder = client.call('create_chat_folder', name='Owned folder', avatar='📂')
            second_folder = client.call('create_chat_folder', name='Second folder')
            client.call('rename_chat_folder', folder=owned_folder['id'], name='Mine', avatar='📁')
            for pinned in (True, False):
                assert client.call('set_chat_folder_pinned', folder=owned_folder['id'], pinned=pinned)['pinned'] == pinned
                row = next(item for item in client.call('list_chats')['folders'] if item['id'] == owned_folder['id'])
                assert row['pinned'] == pinned
            client.call('move_chat_item', kind='chat', item=own_id, parent=owned_folder['id'])
            client.call('move_chat_item', kind='folder', item=owned_folder['id'], parent=second_folder['id'])
            client.call('move_chat_item', expected=False, kind='chat', item=own_id, parent=config['folder']['id'])
            client.call('rename_chat_folder', expected=False, folder=config['folder']['id'], name='Denied')
            client.call('set_chat_folder_pinned', expected=False, folder=config['folder']['id'], pinned=True)
            # A deletion requires a verified user request, including for direct creations.
            client.call('delete_chat', expected=False, chat=own_id, user_quote=f'Elimina @{own_id}.')
            client.call('delete_chat_folder', expected=False, folder=owned_folder['id'], user_quote='Elimina Mine.')
            disposable_quote = 'Crea una chat globale chiamata Disposable.'
            disposable_payload = {**payload, 'sourceText': disposable_quote}
            live.update(build_chat_scope(disposable_payload, root), user_texts(disposable_payload, root))
            disposable = client.call('create_chat', title='Disposable', user_quote=disposable_quote, **common)
            disposable_folder = client.call('create_chat_folder', name='Disposable folder')
            client.call('delete_chat', expected=False, chat=disposable['id'])
            client.call('delete_chat_folder', expected=False, folder=disposable_folder['id'])
            deletion = {**payload, 'sourceText': f"Elimina @{disposable['identifier']} e la cartella Disposable folder.",
                        'chatTargets': [{'id': disposable['id'], 'identifierLabel': disposable['identifier']}],
                        'chatMentionTargets': [disposable['id']]}
            live.update(build_chat_scope(deletion, root), user_texts(deletion, root))
            client.call('delete_chat', chat=disposable['id'], user_quote=deletion['sourceText'])
            client.call('delete_chat_folder', folder=disposable_folder['id'], user_quote=deletion['sourceText'])
            quote = f"Autorizzo modifiche, messaggi, spostamenti e cancellazione di @{user['id']}:read, @{own_id}, della cartella Archive e della cartella Mine."
            authorized = {'conversationId': config['actor'], 'sourceText': quote,
                          'chatTargets': [{'id': user['id'], 'identifierLabel': user['identifier']}, {'id': own_id, 'identifierLabel': own['identifier']}],
                          'chatMentionTargets': [user['id'], own_id]}
            live.update(build_chat_scope(authorized, root), user_texts(authorized, root))
            client.call('rename_chat', chat=user['id'], title='Authorized')
            client.call('set_chat_settings', chat=user['id'], **common)
            client.call('set_chat_pinned', chat=user['id'], pinned=True)
            assert client.call('read_chat_messages', chat=user['id'])['entries'][0]['content'] == 'USER_FIXTURE'
            from engine.chat_access import grant
            from engine.file_access import Policy
            from engine.project_layout import chat_file
            read_file, write_file = root / 'mail-read.txt', root / 'mail-write.txt'
            read_file.write_text('READ FIXTURE')
            write_file.write_text('WRITE FIXTURE')
            grant(root, config['actor'], [str(read_file)], 'read')
            grant(root, config['actor'], [str(write_file)], 'write')
            client.call('write_chat_message', expected=False, chat=user['id'], content='Denied escalation',
                        attachments=[{'path': str(read_file), 'access': 'write'}])
            client.call('write_chat_message', expected=False, chat=user['id'], content='Denied chat escalation',
                        chat_permissions=[{'chat_id': 'unknown', 'access': 'read'}])
            assert client.call('write_chat_message', chat=user['id'], content='Authorized message @' + own_id,
                attachments=[{'path':str(read_file), 'access':'read'}, {'path':str(write_file), 'access':'write'}])['sent']
            recipient = build_chat_scope({'conversationId': user['id']}, root)
            assert Policy(recipient).can_read(str(read_file))
            assert not Policy(recipient).can_modify(str(read_file))
            assert Policy(recipient).can_modify(str(write_file))
            assert own_id in recipient['message_chat_ids']
            assert own_id not in recipient['read_chat_ids']
            assert config['actor'] not in recipient['read_chat_ids']
            assert not Policy(recipient).can_read(str(chat_file(root, config['actor'])))
            client.call('rename_chat_folder', folder=config['folder']['id'], name='Archive', avatar='⭐', user_quote=quote)
            client.call('set_chat_folder_pinned', folder=config['folder']['id'], pinned=True, user_quote=quote)
            client.call('move_chat_item', kind='chat', item=own_id, parent=config['folder']['id'], user_quote=quote)
            client.call('move_chat_item', kind='chat', item=user['id'], parent=second_folder['id'])
            client.call('create_chat_folder', name='Inside user folder', parent=config['folder']['id'], user_quote=quote)
            client.call('delete_chat_folder', folder=owned_folder['id'], user_quote=quote)
            client.call('delete_chat_folder', folder=config['folder']['id'], user_quote=quote)
            client.call('delete_chat', chat=own_id, user_quote=quote)
            client.call('delete_chat', chat=user['id'], user_quote=quote)
            final = client.call('list_chats')
            assert not any(row['id'] in (own_id, user['id']) for row in final['chats'])
            send({'type': 'result', 'ok': True, 'tools': len(schemas), 'createdId': own_id})
        finally:
            client.close()
finally:
    transport.close()
