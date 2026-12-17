"""Global application preferences and the installed YAAM release."""
import json
import math
from pathlib import Path

from engine.provider_registry import SUPPORTED_PROVIDERS
from engine.storage_io import atomic_json, exclusive_lock

MODES = ("always", "background", "never")
STATUSES = ("connected", "not connected", "unknown")
FIELDS_ERROR = "The file is missing required theme, UI scale, language, or connector settings."
LANGUAGE_ERROR = "No language files found in the lang folder."
HINTS_ERROR = "Choose a connected provider, model and effort for typing hints."


def valid_timeout(value):
    return type(value) in (float, int) and math.isfinite(value) and value > 0


def hints_default():
    return dict(enabled=False, provider="", model="", effort="", timeoutMinutes=120)


def hints_valid(value=None):
    if not isinstance(value, dict) or type(value.get("enabled")) is not bool:
        return False
    for key in ("provider", "model", "effort"):
        item = value.get(key)
        if not isinstance(item, str) or len(item.encode("utf-16-le", "surrogatepass")) > 512 or item != item.strip():
            return False
    return ((not value["provider"] or value["provider"] in SUPPORTED_PROVIDERS)
            and ("timeoutMinutes" not in value or valid_timeout(value["timeoutMinutes"]))
            and (not value["enabled"] or all(value[k] for k in ("provider", "model", "effort"))))


def hints_normalize(value=None):
    defaults = hints_default()
    return {k: value.get(k, v) for k, v in defaults.items()} if hints_valid(value) else defaults


def hints_selection(value=None, connectors=None, catalog=None):
    if isinstance(value, dict) and "timeoutMinutes" in value and not valid_timeout(value["timeoutMinutes"]):
        return {"ok": False, "errorKey": "Enter a timeout greater than zero minutes."}
    if not hints_valid(value):
        return {"ok": False, "errorKey": HINTS_ERROR}
    config = hints_normalize(value)
    if config["enabled"]:
        if not isinstance(connectors, dict) or connectors.get(config["provider"]) != "connected":
            return {"ok": False, "errorKey": HINTS_ERROR}
        if not isinstance(catalog, dict) or not catalog.get("ok"):
            return {"ok": False, "errorKey": "Could not load models."}
        model = next((m for m in catalog.get("models") or () if isinstance(m, dict) and m.get("id") == config["model"]), None)
        if model is None:
            return {"ok": False, "errorKey": HINTS_ERROR}
        efforts = model.get("efforts")
        if not isinstance(efforts, list):
            efforts = catalog.get("efforts") or []
        if config["effort"] not in (efforts or ["default"]):
            return {"ok": False, "errorKey": HINTS_ERROR}
    return {"ok": True, "config": config}


def version_of(value):
    if isinstance(value, str) and value.strip() and len(value) <= 64:
        return value
    path = Path(__file__).resolve().parents[1] / "package.json"
    return json.loads(path.read_bytes())["version"]


def defaults(language=None, version=None):
    return dict(theme="dark", language=language, uiScale=1, recentProjects=[], typingHints=hints_default(),
                notifications="always", startupStats=True,
                connectors=dict.fromkeys(SUPPORTED_PROVIDERS, "unknown"), version=version_of(version))


def valid(data=None, languages=None):
    if not isinstance(data, dict):
        return False
    language = data.get("language")
    scale = data.get("uiScale")
    connectors = data.get("connectors")
    projects = data.get("recentProjects")
    version = data.get("version")
    return (data.get("theme") in ("light", "dark") and type(scale) in (int, float) and 0.75 <= scale <= 1.5
            and isinstance(language, str) and bool(language.strip()) and (languages is None or language in languages)
            and isinstance(connectors, dict) and all(connectors.get(k) in STATUSES for k in SUPPORTED_PROVIDERS)
            and isinstance(projects, list) and len(projects) <= 3 and all(isinstance(p, dict) and all(
                isinstance(p.get(k), str) and p[k].strip() for k in ("name", "path")) for p in projects)
            and ("typingHints" not in data or hints_valid(data["typingHints"]))
            and ("notifications" not in data or data["notifications"] in MODES)
            and ("startupStats" not in data or type(data["startupStats"]) is bool)
            and isinstance(version, str) and bool(version.strip()) and len(version) <= 64)


def location(home=None):
    folder = (Path(home) if home else Path.home()) / ".YAAM"
    folder.mkdir(parents=True, exist_ok=True)
    return folder / "YAAM-general-settings.json"


def load(home=None, languages=None, version=None):
    file = location(home)
    first = next(iter(sorted(languages or (), key=str.casefold)), None)
    result = {"ok": False, "file": str(file)}
    # The lock is outside the settings folder so portable exports contain only settings.
    with exclusive_lock(file.parent.parent / ".YAAM-preferences.lock"):
        try:
            parsed = json.loads(file.read_bytes())
        except FileNotFoundError:
            if not first:
                return {**result, "reason": LANGUAGE_ERROR}
            data = defaults(first, version)
            atomic_json(file, data)
            return dict(result, ok=True, created=True, data=data)
        except (ValueError, UnicodeError):
            return {**result, "reason": "The file is not valid JSON."}
        except OSError as error:
            return {**result, "reason": str(error)}
        if not isinstance(parsed, dict):
            return {**result, "reason": FIELDS_ERROR}
        before = {**parsed}
        links = parsed.get("connectors")
        if isinstance(links, dict):
            parsed["connectors"] = {"antigravity": "unknown", "qwen": "unknown", **links}
        parsed["typingHints"] = hints_normalize(parsed.get("typingHints"))
        if not isinstance(parsed.get("recentProjects"), list):
            parsed["recentProjects"] = []
        if parsed.get("notifications") not in MODES:
            parsed["notifications"] = "always"
        # Older profiles have no switch. A damaged value must never enable sending.
        parsed["startupStats"] = parsed.get("startupStats", True) is True
        parsed["version"] = version_of(version)
        if not isinstance(parsed.get("language"), str) or not parsed["language"].strip():
            if not first:
                return {**result, "reason": LANGUAGE_ERROR}
            parsed["language"] = first
        if not valid(parsed, languages):
            return {**result, "reason": FIELDS_ERROR}
        data = {k: parsed[k] for k in ("theme", "uiScale", "language", "typingHints", "notifications", "startupStats", "version")}
        data["connectors"] = {k: parsed["connectors"][k] for k in SUPPORTED_PROVIDERS}
        data["recentProjects"] = [{k: row[k] for k in ("name", "path")} for row in parsed["recentProjects"]]
        if before.get("version") != data["version"]:
            atomic_json(file, {**before, "version": data["version"]})
        return dict(result, ok=True, created=False, data=data)


def merge_snapshot(stored, before, after):
    if not all(isinstance(item, dict) for item in (stored, before, after)):
        return after
    result = dict(stored)
    for key in before.keys() - after.keys():
        result.pop(key, None)
    for key, value in after.items():
        if key not in before:
            result[key] = value
        elif value != before[key]:
            result[key] = merge_snapshot(stored.get(key), before[key], value)
    return result


def save_snapshot(data, home=None, previous=None):
    file = location(home)
    with exclusive_lock(file.parent.parent / ".YAAM-preferences.lock"):
        if previous is not None:
            try:
                stored = json.loads(file.read_bytes())
            except (FileNotFoundError, ValueError):
                stored = None
            data = merge_snapshot(stored, previous, data)
        atomic_json(file, data)


METHODS = {"preferences.load": load, "preferences.save": save_snapshot, "preferences.defaults": defaults,
           "preferences.valid": valid, "hints.valid": hints_valid, "hints.normalize": hints_normalize,
           "hints.selection": hints_selection}
