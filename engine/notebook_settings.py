"""Notebook execution profiles shared by the UI clients."""
import re
from pathlib import Path
from urllib.parse import parse_qs, quote, unquote, urlsplit, urlunsplit

from engine import workspace_settings
from engine.codebase import confined
from engine.storage_io import atomic_json, exclusive_lock

FILE = "notebook-settings.json"
DEFAULT = dict(mode="jupyter", executable="", args=[], extension=".py", language="python")
URL_ERROR = "Enter a valid HTTP or HTTPS Jupyter server address."
FOLDER_ERROR = "Enter a folder relative to the Jupyter server root."
AUTH = "Jupyter refused access. Check the server token."
PROTOCOL = "The server did not return a valid Jupyter response."


def normalize_server(value):
    address = value.get("serverUrl")
    if not isinstance(address, str) or len(address) > 8192:
        raise ValueError(URL_ERROR)
    try:
        url = urlsplit(address.strip())
        host = url.hostname
        if not host or url.scheme not in ("http", "https") or url.username is not None or url.password is not None:
            raise ValueError
        if "\\" in url.netloc or any(c.isspace() or ord(c) < 32 for c in host):
            raise ValueError
        host = "[" + host + "]" if ":" in host else host.encode("idna").decode("ascii")
        port = url.port
        if port is not None and (url.scheme, port) not in (("http", 80), ("https", 443)):
            host += ":" + str(port)
    except (UnicodeError, ValueError):
        raise ValueError(URL_ERROR) from None
    path = url.path or "/"
    remote = value.get("remotePath")
    if remote is not None and not isinstance(remote, str):
        raise ValueError(FOLDER_ERROR)
    remote = (remote or "").strip()
    route = re.search(r"/(?:notebooks|lab/tree|tree)(?:/|$)", path)
    if route:
        if not remote:
            suffix = path[route.end():]
            try:
                if re.search(r"%(?![0-9a-fA-F]{2})", suffix):
                    raise ValueError
                remote = unquote(suffix, errors="strict")
            except (UnicodeError, ValueError):
                raise ValueError(PROTOCOL) from None
            if remote.lower().endswith(".ipynb"):
                remote = remote.rpartition("/")[0]
        path = path[:route.start() + 1]
    elif re.search(r"/lab/?$", path):
        path = re.sub(r"lab/?$", "", path)
    token = value.get("token")
    if token is not None and not isinstance(token, str):
        raise ValueError(AUTH)
    token = (token or "").strip() or parse_qs(url.query).get("token", [""])[0]
    if len(token) > 8192 or re.search(r"[\r\n\x00]", token):
        raise ValueError(AUTH)
    if len(remote) > 4096 or remote.startswith("/") or ".." in remote.split("/") or re.search(r"[\\\x00\r\n]", remote):
        raise ValueError(FOLDER_ERROR)
    path = quote(path, safe="/%:@!$&'()*+,;=-._~").rstrip("/") + "/"
    return dict(mode="remote", serverUrl=urlunsplit((url.scheme, host, path, "", "")), remotePath=remote, token=token)


def normalize(value, check=False):
    if not isinstance(value, dict) or value.get("mode") not in ("jupyter", "remote", "python", "interpreter", "compiler"):
        raise ValueError(workspace_settings.INVALID)
    if value["mode"] == "jupyter":
        return dict(DEFAULT)
    if value["mode"] == "remote":
        return {**DEFAULT, **normalize_server(value)}
    file = value.get("executable")
    if not isinstance(file, str) or "\0" in file or not Path(file).is_absolute():
        raise ValueError(workspace_settings.INVALID)
    args = value.get("args")
    if not isinstance(args, list) or len(args) > 64 or any(not isinstance(s, str) or len(s) > 4096 or "\0" in s for s in args):
        raise ValueError("Enter arguments as a JSON array of strings.")
    if not re.fullmatch(r"\.[a-zA-Z0-9]{1,16}", value.get("extension") or "") or not re.fullmatch(r"[\w+#-]{1,40}", value.get("language") or "", re.ASCII):
        raise ValueError("Enter a valid source extension and language.")
    if check:
        workspace_settings.executable(file)
    return {k: value[k] for k in ("mode", "executable", "args", "extension", "language")}


def notebook_path(project, relative):
    if project and isinstance(relative, str) and relative.lower().endswith(".ipynb"):
        root = Path(project) / "codebase"
        try:
            path = confined(root, relative)
            if path.is_file():
                return path.relative_to(root.absolute()).as_posix()
        except (OSError, ValueError, RuntimeError):
            pass
    raise ValueError(workspace_settings.INVALID)


def saved(project, relative):
    key = notebook_path(project, relative)
    try:
        values = workspace_settings.load(project, FILE)
    except (OSError, ValueError):
        return dict(DEFAULT)
    if not isinstance(values, dict) or key not in values:
        return dict(DEFAULT)
    config = normalize(values[key])
    if config["mode"] == "remote" and values[key].get("encryptedToken"):
        config["encryptedToken"] = values[key]["encryptedToken"]
    return config


def save(project, relative, value, encryptedToken=None):
    key = notebook_path(project, relative)
    config = normalize(value, check=True)
    if config["mode"] == "remote":
        if config.pop("token") or encryptedToken is not None and not isinstance(encryptedToken, str):
            raise ValueError("Secure token storage is unavailable on this computer.")
        if encryptedToken:
            config["encryptedToken"] = encryptedToken
    try:
        path = workspace_settings._path(project, FILE)
        with exclusive_lock(path.with_name(".notebook-settings.lock")):
            try:
                records = workspace_settings.load(project, FILE)
            except (FileNotFoundError, ValueError):
                records = {}
            if not isinstance(records, dict):
                records = {}
            records[key] = config
            atomic_json(path, records)
        return {"ok": True}
    except OSError:
        return {"ok": False, "errorKey": "Could not save notebook execution settings."}


METHODS = {"notebook.path": notebook_path, "notebook.normalizeServer": normalize_server, "notebook.validate": normalize,
           "notebook.load": saved, "notebook.save": save}
