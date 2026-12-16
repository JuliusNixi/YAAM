"""Read the same UI catalogs as Electron for standalone engine windows."""
import html
import json
from pathlib import Path
import re

from engine.paths import ENGINE_ROOT


_SLOTS = re.compile(r'\{\{(\w+)\}\}|\{(\w+)\}', re.ASCII)


def _placeholders(text):
    return sorted(a or b for a, b in _SLOTS.findall(text))


def _valid_translation(key, value):
    return (isinstance(value, str) and bool(value.strip()) and
            (('{' not in key and '{' not in value) or _placeholders(key) == _placeholders(value)))


class DuplicateKey(ValueError):
    pass


class InvalidGroup(ValueError):
    pass


def unique_keys(pairs):
    data = {}
    for key, value in pairs:
        if key in data:
            raise DuplicateKey(key)
        data[key] = value
    return data


def flat_translations(table, groups):
    """Read current groups and legacy top-level labels, rejecting ambiguous overrides."""
    def entries():
        for name, value in table.items():
            if name in groups:
                if not isinstance(value, dict):
                    raise InvalidGroup(name)
                yield from value.items()
            else:
                yield name, value

    return unique_keys(entries())


def bundled_catalogs():
    path = ENGINE_ROOT / 'src/i18n/default-translations.json'
    return json.loads(path.read_bytes(), object_pairs_hook=unique_keys)


def ui_catalog(home=None, locale='en'):
    base = Path.home() if home is None else Path(home)
    directory = base / '.YAAM'
    language = re.split(r'[-_]', locale or 'en', maxsplit=1)[0]
    try:
        settings = json.loads((directory / 'YAAM-general-settings.json').read_text(encoding='utf8'))
        if isinstance(settings, dict) and isinstance(settings.get('language'), str):
            language = settings['language']
    except (OSError, ValueError):
        pass
    defaults = bundled_catalogs()
    groups = defaults['en']
    table = flat_translations(defaults.get(language, groups), groups)
    if re.fullmatch(r'[A-Za-z][A-Za-z0-9_-]*', language):
        try:
            pack = json.loads((directory / 'lang' / (language + '.json')).read_bytes(), object_pairs_hook=unique_keys)
            custom = pack.get('translations') if isinstance(pack, dict) else None
            if isinstance(custom, dict):
                table.update({key: value for key, value in flat_translations(custom, groups).items()
                              if key in table and _valid_translation(key, value)})
        except (OSError, ValueError):
            pass
    return {'language': language, 'translations': table}


def translate(key, variables=None, catalog=None):
    table = (catalog if catalog is not None else ui_catalog())['translations']
    variables = variables or {}
    return _SLOTS.sub(lambda match: str(variables.get(match[1] or match[2], match[0])),
                      table.get(key, key))

def translate_diagnostic(message, catalog=None):
    """Localize a complete application diagnostic, keeping interpolated data literal."""
    catalog = ui_catalog() if catalog is None else catalog
    table = catalog['translations']
    if message in table:
        return table[message]
    if len(message) > 4096:
        return message
    # Exceptions may already contain a file path, a node name or an exit code.
    # Try the most specific matching template first, as the renderer does.
    candidates = []
    for key in table:
        slots = list(_SLOTS.finditer(key))
        if not 1 <= len(slots) <= 4 or ('\n' in message) != ('\n' in key):
            continue
        literal_size = len(key) - sum(m.end() - m.start() for m in slots)
        if literal_size >= 12 and message.startswith(key[:slots[0].start()]) and message.endswith(key[slots[-1].end():]):
            candidates.append((literal_size, key, slots))
    for _, key, slots in sorted(candidates, key=lambda item: -item[0]):
        parts, names, start = [], {}, 0
        for slot in slots:
            name = slot[1] or slot[2]
            parts.append(re.escape(key[start:slot.start()]))
            if name in names:
                parts.append(f'(?P={names[name]})')
            else:
                names[name] = f'p{len(names)}'
                parts.append(f'(?P<{names[name]}>.*?)')
            start = slot.end()
        parts.append(re.escape(key[start:]))
        match = re.fullmatch(''.join(parts), message, re.DOTALL)
        if match:
            return translate(key, {name: match[group] for name, group in names.items()}, catalog)
    return message


# Expand only tokens in the original template. A translated label or a user
# title can contain markup, script terminators or another template token.
_WINDOW_TOKEN = re.compile(r"__(?:STYLE|TITLE|LANG|ICON_[A-Z_]+)__|\[\[(text|js):([^\]\n]+)\]\]")


def render_window_page(template, title, style, icons, icon_uri):
    catalog = ui_catalog()
    slots = {"__TITLE__": html.escape(title), "__STYLE__": style,
             "__LANG__": html.escape(catalog["language"])}
    slots.update({token: icon_uri(name) for token, name in icons})

    def replace(match):
        if match[1] is None:
            return slots[match[0]]
        label = translate(match[2], catalog=catalog)
        if match[1] == "js":
            return json.dumps(label).replace("<", "\\u003c")
        return html.escape(label)

    return _WINDOW_TOKEN.sub(replace, template)
