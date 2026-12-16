import os
import re
import shutil
import subprocess
import sys
import time

_TOKEN = re.compile(r"\{([^{}]+)\}")
_MAX_KEYS = 4000

_ALIASES = {
    "enter": "enter",
    "return": "enter",
    "tab": "tab",
    "esc": "escape",
    "escape": "escape",
    "backspace": "backspace",
    "bksp": "backspace",
    "delete": "delete",
    "del": "delete",
    "space": "space",
    "up": "up",
    "down": "down",
    "left": "left",
    "right": "right",
    "home": "home",
    "end": "end",
    "pageup": "pageup",
    "pgup": "pageup",
    "pagedown": "pagedown",
    "pgdn": "pagedown",
    "insert": "insert",
    "caps": "capslock",
    "capslock": "capslock",
}

_MODS = {
    "ctrl": "ctrl",
    "control": "ctrl",
    "alt": "alt",
    "option": "alt",
    "opt": "alt",
    "shift": "shift",
    "cmd": "cmd",
    "command": "cmd",
    "win": "win",
    "meta": "win",
    "super": "win",
}

_MAC_CODES = {
    "enter": 36,
    "tab": 48,
    "escape": 53,
    "backspace": 51,
    "delete": 117,
    "space": 49,
    "up": 126,
    "down": 125,
    "left": 123,
    "right": 124,
    "home": 115,
    "end": 119,
    "pageup": 116,
    "pagedown": 121,
    "insert": 114,
    "capslock": 57,
}

_WIN_SEND = {
    "enter": "ENTER",
    "tab": "TAB",
    "escape": "ESC",
    "backspace": "BACKSPACE",
    "delete": "DELETE",
    "space": " ",
    "up": "UP",
    "down": "DOWN",
    "left": "LEFT",
    "right": "RIGHT",
    "home": "HOME",
    "end": "END",
    "pageup": "PGUP",
    "pagedown": "PGDN",
    "insert": "INSERT",
    "capslock": "CAPSLOCK",
}

_XDOTOOL = {
    "enter": "Return",
    "tab": "Tab",
    "escape": "Escape",
    "backspace": "BackSpace",
    "delete": "Delete",
    "space": "space",
    "up": "Up",
    "down": "Down",
    "left": "Left",
    "right": "Right",
    "home": "Home",
    "end": "End",
    "pageup": "Page_Up",
    "pagedown": "Page_Down",
    "insert": "Insert",
    "capslock": "Caps_Lock",
}

_WTYPE = {
    "enter": "Return",
    "tab": "Tab",
    "escape": "Esc",
    "backspace": "BackSpace",
    "delete": "Delete",
    "space": "space",
    "up": "Up",
    "down": "Down",
    "left": "Left",
    "right": "Right",
    "home": "Home",
    "end": "End",
    "pageup": "Page_Up",
    "pagedown": "Page_Down",
    "insert": "Insert",
    "capslock": "Caps_Lock",
}


def send_keys(keys, quiet=False, pid=None):
    text = keys if isinstance(keys, str) else str(keys or "")
    if not text:
        raise ValueError("No keys to send.")
    if len(text) > _MAX_KEYS:
        raise ValueError("The keys string is too long.")
    actions = parse_keys(text)
    if not actions:
        raise ValueError("No keys to send.")
    if quiet:
        return _send_quiet(actions, pid)
    if sys.platform == "darwin":
        _send_macos(actions)
    elif os.name == "nt":
        _send_windows(actions)
    else:
        _send_linux(actions)
    return f"Sent {len(actions)} key action(s)."


def parse_keys(text):
    actions = []
    index = 0
    while index < len(text):
        if text[index] == "{":
            match = _TOKEN.match(text, index)
            if not match:
                raise ValueError("Unmatched '{' in keys.")
            actions.append(_parse_token(match.group(1)))
            index = match.end()
            continue
        end = text.find("{", index)
        chunk = text[index:] if end == -1 else text[index:end]
        if chunk:
            actions.append(("text", chunk))
        index = len(text) if end == -1 else end
    return actions


def _parse_token(raw):
    parts = [item.strip() for item in str(raw or "").split("+") if item.strip()]
    if not parts:
        raise ValueError("Empty key token.")
    mods = []
    rest = []
    for part in parts:
        lower = part.lower()
        if lower in _MODS:
            name = _MODS[lower]
            if name not in mods:
                mods.append(name)
            continue
        rest.append(part)
    if len(rest) > 1:
        raise ValueError(f"Invalid key token: {{{raw}}}")
    if not rest:
        raise ValueError(f"Invalid key token: {{{raw}}}")
    key = rest[0]
    special = _special(key)
    if mods:
        return ("chord", tuple(mods), special or key)
    if special:
        return ("key", special)
    if len(key) == 1:
        return ("text", key)
    raise ValueError(f"Unknown key: {key}")


def _special(name):
    lower = str(name or "").strip().lower()
    if lower in _ALIASES:
        return _ALIASES[lower]
    if re.fullmatch(r"f([1-9]|1[0-9]|2[0-4])", lower):
        return lower
    return None


def _run(argv, **kwargs):
    try:
        return subprocess.run(
            argv, capture_output=True, timeout=kwargs.pop("timeout", 30), **kwargs
        )
    except (OSError, subprocess.TimeoutExpired) as error:
        raise RuntimeError(str(error)) from error


def _mac_mods(mods):
    names = {
        "ctrl": "control down",
        "alt": "option down",
        "shift": "shift down",
        "cmd": "command down",
        "win": "command down",
    }
    used = []
    for mod in mods:
        item = names.get(mod)
        if item and item not in used:
            used.append(item)
    return used


def _mac_key_code(key):
    special = _special(key) or str(key).lower()
    if special in _MAC_CODES:
        return _MAC_CODES[special]
    match = re.fullmatch(r"f(\d+)", special)
    if match:
        codes = {
            1: 122,
            2: 120,
            3: 99,
            4: 118,
            5: 96,
            6: 97,
            7: 98,
            8: 100,
            9: 101,
            10: 109,
            11: 103,
            12: 111,
            13: 105,
            14: 107,
            15: 113,
            16: 106,
        }
        return codes.get(int(match.group(1)))
    return None


def _osa_quote(text):
    return str(text).replace("\\", "\\\\").replace('"', '\\"')


def _send_macos(actions):
    lines = ['tell application "System Events"']
    for kind, *rest in actions:
        if kind == "text":
            lines.append(f'  keystroke "{_osa_quote(rest[0])}"')
            continue
        if kind == "key":
            code = _mac_key_code(rest[0])
            if code is None:
                lines.append(f'  keystroke "{_osa_quote(rest[0])}"')
            else:
                lines.append(f"  key code {code}")
            continue
        mods, key = rest
        using = _mac_mods(mods)
        suffix = f" using {{{', '.join(using)}}}" if using else ""
        code = _mac_key_code(key)
        if code is None:
            if len(str(key)) != 1:
                raise ValueError(f"Unknown key: {key}")
            lines.append(f'  keystroke "{_osa_quote(key)}"{suffix}')
        else:
            lines.append(f"  key code {code}{suffix}")
    lines.append("end tell")
    result = _run(["osascript", "-e", "\n".join(lines)])
    if result.returncode != 0:
        err = (result.stderr or b"").decode("utf-8", "replace").strip()
        raise RuntimeError(
            err
            or "Could not send keys. On macOS grant Accessibility permission to Terminal or YAAM."
        )


def _win_escape_text(text):
    out = []
    for char in text:
        if char in "+^%~(){}":
            out.append("{" + char + "}")
        else:
            out.append(char)
    return "".join(out)


def _win_token(kind, *rest):
    if kind == "text":
        return _win_escape_text(rest[0])
    if kind == "key":
        name = _WIN_SEND.get(rest[0])
        if name == " ":
            return " "
        if name:
            return "{" + name + "}"
        if rest[0].startswith("f") and rest[0][1:].isdigit():
            return "{" + rest[0].upper() + "}"
        return _win_escape_text(rest[0])
    mods, key = rest
    prefix = ""
    if "ctrl" in mods:
        prefix += "^"
    if "shift" in mods:
        prefix += "+"
    if "alt" in mods:
        prefix += "%"
    inner = _win_token("key", key)
    if len(inner) == 1:
        return prefix + inner
    return prefix + inner


def _send_windows(actions):
    payload = "".join(_win_token(*action) for action in actions)
    script = (
        "Add-Type -AssemblyName System.Windows.Forms\n"
        "[System.Windows.Forms.SendKeys]::SendWait($env:YAAM_SEND_KEYS)\n"
    )
    env = os.environ.copy()
    env["YAAM_SEND_KEYS"] = payload
    result = _run(
        [
            "powershell",
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            script,
        ],
        env=env,
    )
    if result.returncode != 0:
        err = (result.stderr or b"").decode("utf-8", "replace").strip()
        raise RuntimeError(err or "Could not send keys.")


def _which(name):
    return shutil.which(name)


def _xdo_key(key):
    special = _special(key) or str(key).lower()
    if special in _XDOTOOL:
        return _XDOTOOL[special]
    if re.fullmatch(r"f\d+", special):
        return special.upper()
    if len(str(key)) == 1:
        return str(key)
    return None


def _xdo_chord(mods, key):
    parts = []
    names = {"ctrl": "ctrl", "alt": "alt", "shift": "shift", "cmd": "super", "win": "super"}
    for mod in mods:
        item = names.get(mod)
        if item and item not in parts:
            parts.append(item)
    mapped = _xdo_key(key)
    if not mapped:
        raise ValueError(f"Unknown key: {key}")
    parts.append(mapped)
    return "+".join(parts)


def _send_xdotool(actions):
    binary = _which("xdotool")
    if not binary:
        return False
    for kind, *rest in actions:
        if kind == "text":
            result = _run([binary, "type", "--clearmodifiers", "--", rest[0]])
        elif kind == "key":
            mapped = _xdo_key(rest[0])
            if not mapped:
                raise ValueError(f"Unknown key: {rest[0]}")
            result = _run([binary, "key", "--clearmodifiers", mapped])
        else:
            result = _run(
                [binary, "key", "--clearmodifiers", _xdo_chord(rest[0], rest[1])]
            )
        if result.returncode != 0:
            err = (result.stderr or b"").decode("utf-8", "replace").strip()
            raise RuntimeError(err or "Could not send keys.")
        time.sleep(0.01)
    return True


def _wtype_key(key):
    special = _special(key) or str(key).lower()
    if special in _WTYPE:
        return _WTYPE[special]
    if re.fullmatch(r"f\d+", special):
        return special.upper()
    if len(str(key)) == 1:
        return str(key)
    return None


def _send_wtype(actions):
    binary = _which("wtype")
    if not binary:
        return False
    names = {"ctrl": "ctrl", "alt": "alt", "shift": "shift", "cmd": "logo", "win": "logo"}
    for kind, *rest in actions:
        argv = [binary]
        if kind == "text":
            argv.extend(["--", rest[0]])
        elif kind == "key":
            mapped = _wtype_key(rest[0])
            if not mapped:
                raise ValueError(f"Unknown key: {rest[0]}")
            argv.extend(["-k", mapped])
        else:
            mods, key = rest
            for mod in mods:
                item = names.get(mod)
                if item:
                    argv.extend(["-M", item])
            mapped = _wtype_key(key)
            if not mapped:
                raise ValueError(f"Unknown key: {key}")
            if len(mapped) == 1:
                argv.extend(["--", mapped])
            else:
                argv.extend(["-k", mapped])
            for mod in reversed(list(mods)):
                item = names.get(mod)
                if item:
                    argv.extend(["-m", item])
        result = _run(argv)
        if result.returncode != 0:
            err = (result.stderr or b"").decode("utf-8", "replace").strip()
            raise RuntimeError(err or "Could not send keys.")
        time.sleep(0.01)
    return True


def _send_ydotool(actions):
    binary = _which("ydotool")
    if not binary:
        return False
    for kind, *rest in actions:
        if kind == "text":
            result = _run([binary, "type", "--", rest[0]])
        elif kind == "key":
            mapped = _xdo_key(rest[0])
            if not mapped:
                raise ValueError(f"Unknown key: {rest[0]}")
            result = _run([binary, "key", mapped])
        else:
            result = _run([binary, "key", _xdo_chord(rest[0], rest[1])])
        if result.returncode != 0:
            err = (result.stderr or b"").decode("utf-8", "replace").strip()
            raise RuntimeError(err or "Could not send keys.")
        time.sleep(0.01)
    return True


def _send_linux(actions):
    if os.environ.get("WAYLAND_DISPLAY") and _send_wtype(actions):
        return
    if _send_xdotool(actions):
        return
    if _send_wtype(actions):
        return
    if _send_ydotool(actions):
        return
    raise RuntimeError(
        "Could not send keys. On Linux install xdotool (X11) or wtype/ydotool (Wayland)."
    )


def _send_quiet(actions, pid=None):
    from engine.window_at import last_quiet_target, target_from_pid

    target = target_from_pid(pid) if pid not in (None, "", 0, "0") else last_quiet_target()
    if target is None:
        raise RuntimeError(
            "quiet send_keys needs a target window. "
            "Call YAAM_mouse with quiet=true first, or pass pid."
        )
    if sys.platform == "darwin":
        _send_macos_quiet(actions, target)
    elif os.name == "nt":
        _send_windows_quiet(actions, target)
    else:
        _send_linux_quiet(actions, target)
    who = f"pid {target.pid}" if target.pid else f"window {target.window_id}"
    return f"Sent {len(actions)} key action(s) quietly to {who} without changing keyboard focus."


def _mac_flags(mods):
    mask = 0
    names = {
        "shift": 0x00020000,
        "ctrl": 0x00040000,
        "alt": 0x00080000,
        "cmd": 0x00100000,
        "win": 0x00100000,
    }
    for mod in mods or ():
        mask |= names.get(mod, 0)
    return mask


def _send_macos_quiet(actions, target):
    from ctypes import c_bool, c_int32, c_uint16, c_uint32, c_void_p, cdll, util

    pid = int(target.pid or 0)
    if pid <= 0:
        raise RuntimeError("Could not find a process to send keys to.")
    path = util.find_library("CoreGraphics") or (
        "/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics"
    )
    cg = cdll.LoadLibrary(path)
    cf_path = util.find_library("CoreFoundation") or (
        "/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation"
    )
    cf = cdll.LoadLibrary(cf_path)
    cg.CGEventCreateKeyboardEvent.argtypes = [c_void_p, c_uint16, c_bool]
    cg.CGEventCreateKeyboardEvent.restype = c_void_p
    cg.CGEventSetFlags.argtypes = [c_void_p, c_uint32]
    cg.CGEventSetFlags.restype = None
    cg.CGEventKeyboardSetUnicodeString.argtypes = [c_void_p, c_uint32, c_void_p]
    cg.CGEventKeyboardSetUnicodeString.restype = None
    cg.CGEventPostToPid.argtypes = [c_int32, c_void_p]
    cg.CGEventPostToPid.restype = None
    cf.CFRelease.argtypes = [c_void_p]
    cf.CFRelease.restype = None
    dest = c_int32(pid)

    def post_key(code, down, flags=0, unicode_text=None):
        event = cg.CGEventCreateKeyboardEvent(None, c_uint16(int(code or 0)), c_bool(down))
        if not event:
            raise RuntimeError("Could not send keys.")
        if flags:
            cg.CGEventSetFlags(event, c_uint32(flags))
        if unicode_text:
            data = unicode_text.encode("utf-16-le")
            count = max(1, len(data) // 2)
            buf = (c_uint16 * count).from_buffer_copy(data)
            cg.CGEventKeyboardSetUnicodeString(event, c_uint32(count), buf)
        cg.CGEventPostToPid(dest, event)
        cf.CFRelease(event)

    for kind, *rest in actions:
        if kind == "text":
            for char in rest[0]:
                post_key(0, True, unicode_text=char)
                post_key(0, False, unicode_text=char)
                time.sleep(0.005)
            continue
        if kind == "key":
            code = _mac_key_code(rest[0]) or 0
            post_key(code, True)
            post_key(code, False)
            continue
        mods, key = rest
        flags = _mac_flags(mods)
        code = _mac_key_code(key)
        if code is None and len(str(key)) == 1:
            post_key(0, True, flags, unicode_text=str(key))
            post_key(0, False, flags, unicode_text=str(key))
        elif code is None:
            raise ValueError(f"Unknown key: {key}")
        else:
            post_key(code, True, flags)
            post_key(code, False, flags)


def _win_vk(key):
    specials = {
        "enter": 0x0D,
        "tab": 0x09,
        "escape": 0x1B,
        "backspace": 0x08,
        "delete": 0x2E,
        "space": 0x20,
        "up": 0x26,
        "down": 0x28,
        "left": 0x25,
        "right": 0x27,
        "home": 0x24,
        "end": 0x23,
        "pageup": 0x21,
        "pagedown": 0x22,
        "insert": 0x2D,
        "capslock": 0x14,
    }
    name = _special(key) or str(key).lower()
    if name in specials:
        return specials[name]
    match = re.fullmatch(r"f(\d+)", name)
    if match:
        index = int(match.group(1))
        if 1 <= index <= 24:
            return 0x70 + index - 1
    if len(str(key)) == 1:
        return ord(str(key).upper())
    return None


def _send_windows_quiet(actions, target):
    import ctypes

    hwnd = target.hwnd
    if not hwnd:
        raise RuntimeError("Could not find a window to send keys to.")
    user32 = ctypes.windll.user32
    user32.PostMessageW.argtypes = [
        ctypes.c_void_p,
        ctypes.c_uint32,
        ctypes.c_uint32,
        ctypes.c_uint32,
    ]
    user32.PostMessageW.restype = ctypes.c_int32
    wm_keydown = 0x0100
    wm_keyup = 0x0101
    wm_char = 0x0102
    vk_shift, vk_ctrl, vk_alt = 0x10, 0x11, 0x12

    def post(msg, wparam, lparam=0):
        user32.PostMessageW(hwnd, msg, wparam, lparam)

    for kind, *rest in actions:
        if kind == "text":
            for char in rest[0]:
                post(wm_char, ord(char))
                time.sleep(0.005)
            continue
        if kind == "key":
            vk = _win_vk(rest[0])
            if vk is None:
                raise ValueError(f"Unknown key: {rest[0]}")
            post(wm_keydown, vk)
            post(wm_keyup, vk)
            continue
        mods, key = rest
        vk = _win_vk(key)
        if vk is None:
            raise ValueError(f"Unknown key: {key}")
        if "ctrl" in mods:
            post(wm_keydown, vk_ctrl)
        if "shift" in mods:
            post(wm_keydown, vk_shift)
        if "alt" in mods:
            post(wm_keydown, vk_alt)
        post(wm_keydown, vk)
        post(wm_keyup, vk)
        if "alt" in mods:
            post(wm_keyup, vk_alt)
        if "shift" in mods:
            post(wm_keyup, vk_shift)
        if "ctrl" in mods:
            post(wm_keyup, vk_ctrl)


def _send_linux_quiet(actions, target):
    binary = _which("xdotool")
    if not binary or not target.window_id:
        raise RuntimeError(
            "quiet send_keys on Linux needs xdotool and a window id. "
            "Call YAAM_mouse with quiet=true first."
        )
    wid = str(int(target.window_id))
    for kind, *rest in actions:
        if kind == "text":
            result = _run(
                [binary, "type", "--window", wid, "--clearmodifiers", "--", rest[0]]
            )
        elif kind == "key":
            mapped = _xdo_key(rest[0])
            if not mapped:
                raise ValueError(f"Unknown key: {rest[0]}")
            result = _run(
                [binary, "key", "--window", wid, "--clearmodifiers", mapped]
            )
        else:
            result = _run(
                [
                    binary,
                    "key",
                    "--window",
                    wid,
                    "--clearmodifiers",
                    _xdo_chord(rest[0], rest[1]),
                ]
            )
        if result.returncode != 0:
            err = (result.stderr or b"").decode("utf-8", "replace").strip()
            raise RuntimeError(err or "Could not send keys.")
        time.sleep(0.01)
