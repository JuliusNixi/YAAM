"""Extract Python catalog references without importing or executing the engine."""
import ast
import json
import os
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
values, references, pages = set(), [], []


def sources():
    for directory, subdirs, names in os.walk(ROOT / 'engine'):
        subdirs[:] = [name for name in subdirs if not name.startswith('.') and name != '__pycache__']
        for name in names:
            if name.endswith('.py'):
                yield Path(directory) / name


catalog = json.loads((ROOT / 'engine' / 'mcp_catalog.json').read_text(encoding='utf8'))
for entries in catalog.values():
    for entry in entries:
        if 'description' in entry:
            values.add(entry['description'])


for file in sorted(sources()):
    tree = ast.parse(file.read_text(encoding='utf8'))
    constants = {}
    for node in ast.walk(tree):
        if isinstance(node, ast.Constant) and isinstance(node.value, str):
            values.add(node.value)
            if node.value.lstrip().lower().startswith('<!doctype html>'):
                pages.append({'file': str(file.relative_to(ROOT)), 'source': node.value})
                for match in re.finditer(r'\[\[(?:text|js):([^\]\n]+)\]\]', node.value):
                    references.append({'file': str(file.relative_to(ROOT)), 'line': node.lineno + node.value.count('\n', 0, match.start()), 'key': match[1]})
        if isinstance(node, ast.Assign) and isinstance(node.value, ast.Constant) and isinstance(node.value.value, str):
            for target in node.targets:
                if isinstance(target, ast.Name):
                    constants[target.id] = node.value.value
    def strings(node):
        if isinstance(node, ast.Constant) and isinstance(node.value, str):
            return [node.value]
        if isinstance(node, ast.JoinedStr) or isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
            def parts(expr):
                if isinstance(expr, ast.JoinedStr):
                    for value in expr.values:
                        yield from parts(value)
                elif isinstance(expr, ast.BinOp) and isinstance(expr.op, ast.Add):
                    yield from parts(expr.left)
                    yield from parts(expr.right)
                elif isinstance(expr, ast.Constant) and isinstance(expr.value, str):
                    yield expr.value
                else:
                    yield expr.value if isinstance(expr, ast.FormattedValue) else expr

            template, variables = [], {}
            for part in parts(node):
                if isinstance(part, str):
                    template.append(part)
                    continue
                expr = part
                if isinstance(expr, ast.Call) and isinstance(expr.func, ast.Name) and expr.func.id == 'str' and expr.args:
                    expr = expr.args[0]
                base = expr.id if isinstance(expr, ast.Name) else expr.attr if isinstance(expr, ast.Attribute) else 'value'
                name, index = base, 1
                source = ast.dump(expr)
                while name in variables and variables[name] != source:
                    index += 1
                    name = base + str(index)
                variables[name] = source
                template.append('{' + name + '}')
            result = ''.join(template)
            return [result] if re.search('[A-Za-z]', re.sub(r'\{\w+\}', '', result)) else []
        if isinstance(node, ast.Name):
            return [constants[node.id]] if node.id in constants else []
        if isinstance(node, ast.BoolOp):
            return [s for term in node.values for s in strings(term)]
        if isinstance(node, ast.IfExp):
            return strings(node.body) + strings(node.orelse)
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr in ("format", "replace"):
            return strings(node.func.value)
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == 'str' and node.args:
            return strings(node.args[0])
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr == 'get' and len(node.args) == 2:
            return strings(node.args[1])
        return []
    def record(node):
        for value in strings(node):
            if value:
                references.append({'file': str(file.relative_to(ROOT)), 'line': node.lineno, 'key': value})
    def diagnostic(node):
        for value in strings(node):
            if re.search(r'[A-Za-zÀ-ž].*\s+.*[A-Za-zÀ-ž]', re.sub(r'\{\w+\}', '', value.strip())):
                references.append({'file': str(file.relative_to(ROOT)), 'line': node.lineno, 'key': value.strip(), 'diagnostic': True})
    for node in ast.walk(tree):
        if isinstance(node, ast.Raise) and isinstance(node.exc, ast.Call) and node.exc.args:
            diagnostic(node.exc.args[0])
        if isinstance(node, ast.Dict):
            fields = {k.value for k in node.keys if isinstance(k, ast.Constant)}
            for key, value in zip(node.keys, node.values):
                if isinstance(key, ast.Constant) and key.value in ('key', 'errorKey', 'noticeKey'):
                    record(value)
                # Automatic parent follow-ups are provider instructions, not display messages.
                if isinstance(key, ast.Constant) and (key.value in ('detail', 'error', 'stderr', 'failureReason')
                        or key.value == 'reason' and fields.intersection(('mode', 'available', 'ok', 'decision', 'status'))
                        or key.value == 'message' and not {'automatic', 'payload', 'scope'} <= fields):
                    diagnostic(value)
                if isinstance(key, ast.Constant) and key.value == 'title' and any(isinstance(k, ast.Constant) and k.value == 'kind' for k in node.keys):
                    record(value)
        if isinstance(node, ast.keyword) and node.arg in ('detail', 'error', 'stderr', 'reason', 'failureReason'):
            diagnostic(node.value)
        if isinstance(node, ast.keyword) and node.arg in ('errorKey', 'noticeKey', 'messageKey'):
            record(node.value)
        if isinstance(node, ast.Assign) and any(
                isinstance(target, ast.Attribute) and target.attr == 'failure'
                or isinstance(target, ast.Subscript) and isinstance(target.slice, ast.Constant)
                and target.slice.value in ('error', 'detail', 'failureReason', 'reason')
                or isinstance(target, ast.Name) and target.id == 'reason' for target in node.targets):
            diagnostic(node.value)
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr == 'append' and isinstance(node.func.value, ast.Name) and node.func.value.id == 'warnings' and node.args:
            diagnostic(node.args[0])
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute):
            if node.func.attr == 'finish' and len(node.args) >= 3:
                diagnostic(node.args[2])
            if node.func.attr == 'error' and isinstance(node.func.value, ast.Name) and node.func.value.id == 'parser' and node.args:
                record(node.args[0])
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name):
            if node.func.id in ('EngineError', 't', 'translate', 'error') and node.args:
                record(node.args[0])
json.dump({'values': sorted(values), 'references': references, 'pages': pages}, __import__('sys').stdout)
