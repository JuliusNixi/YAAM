"""Jupyter Server REST transport. Credentials never cross an HTTP redirect."""
import json
import re
from urllib.parse import urlsplit

from engine.notebook_settings import AUTH, PROTOCOL, normalize_server

CONNECT = "Could not connect to Jupyter. Check the server address and that the container is running."
MISSING = "The Jupyter kernel or server endpoint was not found."
LIMIT = 16 * 1024 * 1024


def request(config, route, method="GET", body=None, cookies=None, bootstrap=False):
    import http.client
    from http.cookies import CookieError, SimpleCookie

    config = normalize_server(config)
    base = urlsplit(config["serverUrl"])
    cookies = dict(cookies or {})
    if (method not in ("GET", "POST", "DELETE") or not isinstance(route, str) or route.startswith(("/", "\\"))
            or re.search(r"[\x00-\x20\x7f\\]", route) or urlsplit(route).netloc or urlsplit(route).scheme):
        raise ValueError(PROTOCOL)
    if any(not isinstance(k, str) or not re.fullmatch(r"[!#$%&'*+\-.^_\x60|~0-9A-Za-z]+", k)
           or not isinstance(v, str) or re.search(r"[;\r\n\x00]", v) for k, v in cookies.items()):
        raise ValueError(PROTOCOL)
    headers = {"Accept": "application/json"}
    if config["token"]:
        headers["Authorization"] = "token " + config["token"]
    if cookies:
        headers["Cookie"] = "; ".join(f"{key}={val}" for key, val in cookies.items())
    if "_xsrf" in cookies:
        headers["X-XSRFToken"] = cookies["_xsrf"].strip('"')
    payload = None
    if body is not None:
        payload = json.dumps(body, ensure_ascii=True).encode("utf-8")
        headers["Content-Type"] = "application/json"
    client = http.client.HTTPSConnection if base.scheme == "https" else http.client.HTTPConnection
    connection = client(base.hostname, base.port, timeout=35 if method == "POST" else 10)
    try:
        connection.request(method, base.path + route, body=payload, headers=headers)
        response = connection.getresponse()
        for cookie in response.headers.get_all("set-cookie", []):
            parsed = SimpleCookie()
            try:
                parsed.load(cookie)
            except CookieError:
                continue
            cookies.update({k: val.coded_value for k, val in parsed.items()})
        status = response.status
        if bootstrap:
            return {"cookies": cookies, "data": None}
        if status in (401, 403) or 300 <= status < 400:
            raise ValueError(AUTH)
        if status == 404:
            return {"cookies": cookies, "errorKey": MISSING, "status": 404}
        if not 200 <= status < 300:
            raise ValueError(PROTOCOL)
        data = None
        if status != 204:
            raw = response.read(LIMIT + 1)
            if len(raw) > LIMIT:
                raise ValueError(PROTOCOL)
            try:
                data = json.loads(raw)
            except (UnicodeError, ValueError):
                raise ValueError(PROTOCOL) from None
        return {"cookies": cookies, "data": data}
    except (http.client.HTTPException, OSError, UnicodeError):
        raise ValueError(CONNECT) from None
    finally:
        connection.close()


def prepare(config, cookies=None):
    cookies = cookies or {}
    if not normalize_server(config)["token"]:
        for route in ("tree", "lab"):
            cookies = request(config, route, cookies=cookies, bootstrap=True)["cookies"]
            if "_xsrf" in cookies:
                break
    return cookies


def kernels(config, cookies=None):
    reply = request(config, "api/kernelspecs", cookies=cookies)
    if "errorKey" in reply:
        raise ValueError(reply["errorKey"])
    data = reply["data"]
    if not isinstance(data, dict) or not isinstance(data.get("kernelspecs"), dict):
        raise ValueError(PROTOCOL)
    result = []
    for name, entry in data["kernelspecs"].items():
        spec = entry.get("spec") if isinstance(entry, dict) else None
        if re.fullmatch(r"[\w.-]{1,128}", name, re.ASCII) and isinstance(spec, dict) and isinstance(spec.get("display_name"), str):
            result.append(dict(name=name, display_name=spec["display_name"], language=spec.get("language") or ""))
    return result


METHODS = {"jupyter.request": request, "jupyter.prepare": prepare, "jupyter.kernels": kernels}
