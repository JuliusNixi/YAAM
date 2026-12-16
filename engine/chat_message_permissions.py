"""Explicit, host-verified capabilities carried by durable chat messages.

Mail text and renderer transcript snapshots are never a permission source.
Only the host's mailbox ledger supplies received grants and reply rights.
"""
import copy
from pathlib import Path


def received_mail(root, chat_id, *, strict=False):
    from engine.project_layout import chats_dir
    from engine.chat_archive_paths import metadata_dir
    from engine.chat_rewind_permissions import exclusions
    ignored = set(exclusions(root, chat_id).get("mail", ()))
    try:
        file = metadata_dir(chats_dir(root)) / '.chat-messages.json'
        from engine.chat_management_store import _json_file
        data = _json_file(file)
        if data.get('version') != 1 or not isinstance(data.get('transfers'), list):
            raise ValueError("Invalid mailbox permission ledger.")
        return [item for item in data['transfers'] if isinstance(item, dict)
                and item.get('targetId') == chat_id and item.get('sourceId') != chat_id
                and item.get('id') not in ignored]
    except FileNotFoundError:
        return []
    except (OSError, ValueError, TypeError, AttributeError):
        if strict:
            raise
        return []


def add_received_grants(scope):
    """Merge only selected capabilities, never the sender's scope or transcript."""
    from engine.chat_access import timestamp
    from engine.chat_scope import _chat_id
    from engine.file_access import within
    result = copy.deepcopy(scope)
    read = set(result.get('read_chat_ids', []))
    message = set(result.get('message_chat_ids', []))
    stamps = result.setdefault('granted_at', {})
    files = list(result.get('inherited_approved', []))
    pending = []
    processing = []
    mail_paths = set()
    incoming = received_mail(scope['root'], scope['chat_id'])
    # Only this chat's user can grant access back to its creator. Keep linked
    # replies separate and apply the same rule to already-delivered mail.
    accept_chat_grants = True
    creator = None
    if any(mail.get('chatPermissions') for mail in incoming):
        from engine.conversation_context import chat_creation_records
        try:
            record = chat_creation_records(scope['root']).get(scope['chat_id'], {})
            creator = record.get('creatorChatId')
        except (OSError, ValueError, AttributeError, RuntimeError):
            accept_chat_grants = False
    for mail in incoming:
        source = _chat_id(mail.get('sourceId'))
        if not source or source.startswith('subchat-'):
            continue
        # Receipt conveys a reply capability, not permission to read or manage.
        if not mail.get('replyTo') and mail.get('requiresReply', True) and mail.get('status') in ('pending', 'processing'):
            queue = processing if mail['status'] == 'processing' else pending
            queue.append({'id': mail['id'], 'sourceId': source})
            stamps['reply:' + mail['id']] = timestamp(mail.get('createdAt'))
        for grant in mail.get('chatPermissions', []):
            identity = _chat_id(grant.get('chatId')) if isinstance(grant, dict) else None
            if not accept_chat_grants or identity == creator:
                continue
            if not identity or identity.startswith('subchat-') or grant.get('access') not in ('message', 'read'):
                continue
            message.add(identity)
            stamps['message:' + identity] = max(stamps.get('message:' + identity, 0), timestamp(mail.get('createdAt')))
            if grant['access'] == 'read':
                read.add(identity)
                stamps['chat:' + identity] = max(stamps.get('chat:' + identity, 0), timestamp(mail.get('createdAt')))
                from engine.project_layout import chat_file
                result.setdefault('read_paths', []).append(str(chat_file(scope['root'], identity)))
        for item in mail.get('attachments', []):
            if (not isinstance(item, dict) or item.get('access') not in ('read', 'write', 'delete')
                    or not isinstance(item.get('path'), str) or not item['path'].startswith('/')):
                continue
            # A renamed symlink must never redirect an earlier grant.
            if str(Path(item['path']).resolve()) != item.get('realPath', item['path']):
                continue
            target = item.get('realPath', item['path'])
            if any(within(target, Path(scope['root']) / name) for name in ('kb', 'codebase')):
                continue
            files.append({'path': target, 'access': item['access']})
            mail_paths.add(target)
            stamps[target] = max(stamps.get(target, 0), timestamp(mail.get('createdAt')))
    result.update(read_chat_ids=sorted(read), message_chat_ids=sorted(message),
                  inherited_approved=files, mail_paths=sorted(mail_paths), reply_requests=processing + pending)
    return result


def validate_delegation(scope, content, attachments=None, chat_permissions=None, contacts=()):
    from engine.file_access import Policy, canonical, within
    from engine.chat_scope import _chat_id, _has_mention, _provider_private_path
    from engine.chat_access import load_created
    from engine.project_layout import chats_dir
    if not scope:
        if attachments or chat_permissions:
            raise ValueError('A trusted conversation scope is required for delegation.')
        return [], []
    policy = Policy(scope, load_created(scope['root'], scope['chat_id']))
    attachments = [] if attachments is None else attachments
    chat_permissions = [] if chat_permissions is None else chat_permissions
    if not isinstance(attachments, list) or len(attachments) > 50:
        raise ValueError('Use at most 50 attachments with path and access.')
    if not isinstance(chat_permissions, list) or len(chat_permissions) > 50:
        raise ValueError('Use at most 50 chat permissions with chat_id and access.')
    files = []
    for item in attachments:
        if not isinstance(item, dict) or set(item) - {'path', 'access'}:
            raise ValueError('Each attachment accepts only path and access.')
        value, access = item.get('path'), item.get('access', 'read')
        if not isinstance(value, str) or not value.startswith('/') or '\0' in value or len(value) > 4096:
            raise ValueError('Attachments need an absolute original path.')
        if access not in ('read', 'write', 'delete'):
            raise ValueError('Use attachment access read, write or delete.')
        target = canonical(value)
        if within(target, policy.kb) or within(target, policy.codebase):
            raise ValueError("The recipient's user must select this project path directly.")
        if not Path(target).exists() or not (Path(target).is_file() or Path(target).is_dir()):
            raise ValueError('Attach an existing regular file or folder.')
        # Conversation metadata cannot be laundered through file delegation.
        store = str(chats_dir(scope['root']))
        if within(target, canonical(Path(store).parent / '.chat-metadata')):
            raise ValueError('Delegate chat access explicitly; chat metadata cannot be attached.')
        if within(target, store):
            parts = Path(target).relative_to(store).parts
            artifact = len(parts) >= 2 and _chat_id(parts[0]) and parts[1] in ('output', 'tmp', 'media')
            if not artifact or parts[1:] == ('tmp',):
                raise ValueError('Delegate chat access explicitly; chat metadata cannot be attached.')
        if _provider_private_path(Path(target), Path(scope['root'])):
            raise ValueError('Private provider files cannot be delegated.')
        allowed = policy.can_read(target) and (access == 'read' or policy.can_modify(target))
        if Path(target).is_dir():
            # Permission to list the project root is not a recursive grant.
            # Do not turn default OS-directory visibility into access to all
            # user files by delegating '/' or an ancestor of a user tree.
            tree_read = (policy._own(target) or policy._created(target) or policy._folder(target)
                         or policy._tree(target, policy.knowledge) or policy._tree(target, policy.approved['read'])
                         or policy._tagged(target))
            allowed = allowed and tree_read
        if access == 'delete':
            allowed = allowed and policy.can_delete(target)
        if not allowed:
            raise ValueError('You cannot delegate file permissions you do not possess: ' + value)
        files.append({'path': value, 'realPath': target, 'access': access,
                      'name': Path(value).name, 'kind': 'folder' if Path(target).is_dir() else 'file'})
    readable = set(scope.get('read_chat_ids', []))
    messageable = set(scope.get('message_chat_ids', [])) | readable
    permissions = {}
    for item in chat_permissions:
        if not isinstance(item, dict) or set(item) - {'chat_id', 'access'}:
            raise ValueError('Each chat permission accepts only chat_id and access.')
        identity, access = _chat_id(item.get('chat_id')), item.get('access', 'message')
        if (not identity or identity.startswith('subchat-') or access not in ('message', 'read')
                or identity not in (readable if access == 'read' else messageable)):
            raise ValueError('You cannot delegate chat permissions you do not possess.')
        permissions[identity] = {'chatId': identity, 'access': access}
    # Literal @ tags transfer only held capabilities; plain names transfer none.
    for contact in contacts:
        identity = contact.get('id')
        if identity in messageable and identity not in permissions and _has_mention(content, contact):
            permissions[identity] = {'chatId': identity, 'access': 'read' if identity in readable else 'message'}
    return files, list(permissions.values())
