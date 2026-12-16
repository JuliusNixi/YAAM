"""Install and align language catalogs while preserving the user's translations."""
import json
from pathlib import Path
import unicodedata

from engine.i18n import (DuplicateKey, InvalidGroup, _valid_translation, bundled_catalogs, flat_translations,
                         ui_catalog, unique_keys)
from engine.paths import ENGINE_ROOT
from engine.storage_io import atomic_json, exclusive_lock


def issue(key, **variables):
    return {"key": key, "variables": variables}


def scheme_issue(data=None):
    if not isinstance(data, list) or not data:
        return issue("scheme.json must be a non-empty array of strings.")
    seen = set()
    for label in data:
        if not isinstance(label, str) or not label:
            return issue("scheme.json must contain only non-empty strings.")
        if label in seen:
            return issue('Duplicate label in scheme.json: "{label}".', label=label)
        seen.add(label)
    return None


def unpack_table(table, groups, file):
    try:
        return flat_translations(table, groups), None
    except DuplicateKey:
        return None, issue("{file} has duplicate translation keys.", file=file)
    except InvalidGroup as exc:
        return None, issue("{file} must be a JSON object.", file=f"{file} ({exc})")


def pack_issue(data, scheme, file, groups=None):
    if not isinstance(data, dict):
        return issue("{file} must be a JSON object.", file=file)
    if not isinstance(data.get("lang_name"), str) or not data["lang_name"].strip():
        return issue('{file} is missing a valid "lang_name" string.', file=file)
    table = data.get("translations")
    if not isinstance(table, dict):
        return issue('{file} is missing a valid "translations" object.', file=file)
    if groups is None:
        groups = bundled_catalogs()["en"]
    labels, problem = unpack_table(table, groups, file)
    if problem:
        return problem
    for group in table.keys() & groups.keys():
        for key in table[group]:
            if key not in groups[group]:
                return issue('{file} has unexpected translation key "{key}".', file=f"{file} ({group})", key=key)
    keys = set(scheme)
    for key, value in labels.items():
        if key not in keys:
            return issue('{file} has unexpected translation key "{key}".', file=file, key=key)
        if not isinstance(value, str):
            return issue('{file} translation for "{key}" must be a string.', file=file, key=key)
    for key in scheme:
        if key not in labels:
            return issue('{file} is missing translation for "{key}".', file=file, key=key)
    return None


def load(home=None):
    directory = (Path(home) if home else Path.home()) / ".YAAM" / "lang"
    directory.mkdir(parents=True, exist_ok=True)
    bundled = ENGINE_ROOT / "src" / "i18n"
    original = bundled / "scheme.json"
    scheme = json.loads(original.read_bytes())
    error = scheme_issue(scheme)
    if error:
        return {"ok": False, "file": str(original), "issue": error}
    bundled_file = bundled / "default-translations.json"
    try:
        defaults = bundled_catalogs()
    except DuplicateKey:
        return {"ok": False, "file": str(bundled_file),
                "issue": issue("{file} has duplicate translation keys.", file=bundled_file.name)}
    groups = defaults["en"]
    for language, table in defaults.items():
        problem = pack_issue(dict(lang_name=language, translations=table), scheme, bundled_file.name, groups)
        if problem:
            return {"ok": False, "file": str(bundled_file), "issue": problem}
    packs = []
    with exclusive_lock(directory.parent / ".lang.lock"):
        file = directory / "scheme.json"
        try:
            match = json.loads(file.read_bytes()) == scheme
        except (FileNotFoundError, ValueError):
            match = False
        if not match:
            atomic_json(file, scheme, ensure_ascii=False)
        for id, name in (("en", "English"), ("it", "Italiano")):
            file = directory / (id + ".json")
            if not file.exists():
                atomic_json(file, dict(lang_name=name, translations=defaults[id]), ensure_ascii=False)
        for file in sorted(directory.glob("*.json")):
            if file.name == "scheme.json":
                continue
            try:
                parsed = json.loads(file.read_bytes(), object_pairs_hook=unique_keys)
            except DuplicateKey:
                return {"ok": False, "file": str(file), "issue": issue("{file} has duplicate translation keys.", file=file.name)}
            except (ValueError, OSError):
                return {"ok": False, "file": str(file), "issue": issue("{file} is not valid JSON.", file=file.name)}
            if isinstance(parsed, dict) and isinstance(parsed.get("translations"), dict):
                table = parsed["translations"]
                custom, problem = unpack_table(table, groups, file.name)
                if problem:
                    return {"ok": False, "file": str(file), "issue": problem}
                fallback = defaults.get(file.stem, {})
                aligned = {}
                for group, labels in groups.items():
                    standard = fallback.get(group, {})
                    aligned[group] = {key: custom[key] if _valid_translation(key, custom.get(key))
                                      else standard.get(key, key) for key in labels}
                parsed["translations"] = aligned
                # Materialize the complete catalog, including legacy flat overrides.
                if (table != aligned or list(table) != list(aligned)
                        or any(list(table[group]) != list(labels) for group, labels in aligned.items())):
                    atomic_json(file, parsed, ensure_ascii=False)
            problem = pack_issue(parsed, scheme, file.name, groups)
            if problem:
                return {"ok": False, "file": str(file), "issue": problem}
            packs.append(dict(id=file.stem, file=str(file), lang_name=parsed["lang_name"].strip(),
                              translations=flat_translations(parsed["translations"], groups)))
    packs.sort(key=lambda item: unicodedata.normalize("NFKD", item["lang_name"].casefold()))
    return dict(ok=True, dir=str(directory), scheme=scheme, languages=packs)


METHODS = {"languages.load": load, "languages.bootstrap": ui_catalog, "languages.validateScheme": scheme_issue,
           "languages.validateFile": pack_issue}
