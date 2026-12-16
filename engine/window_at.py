import os
import sys
from ctypes import (
    POINTER,
    Structure,
    byref,
    c_char_p,
    c_double,
    c_int32,
    c_long,
    c_uint32,
    c_void_p,
    cdll,
    util,
)

from engine.displays import _core_graphics, _run, _which

_LAST = None
_CF_UTF8 = 0x08000100
_CF_INT = 9
_CF_DOUBLE = 13


class WindowTarget:
    __slots__ = ("pid", "window_id", "x", "y", "width", "height", "hwnd")

    def __init__(self, pid, window_id, x, y, width, height, hwnd=None):
        self.pid = int(pid) if pid else 0
        self.window_id = int(window_id) if window_id else 0
        self.x = int(x)
        self.y = int(y)
        self.width = int(width)
        self.height = int(height)
        self.hwnd = hwnd

    def local(self, abs_x, abs_y):
        return int(abs_x) - self.x, int(abs_y) - self.y


def last_quiet_target():
    return _LAST


def set_last_quiet_target(target):
    global _LAST
    _LAST = target
    return target


def target_from_pid(pid):
    try:
        value = int(pid)
    except (TypeError, ValueError):
        value = 0
    if value <= 0:
        return last_quiet_target()
    last = last_quiet_target()
    if last and last.pid == value:
        return last
    if os.name == "nt":
        return _windows_window_for_pid(value)
    return WindowTarget(value, 0, 0, 0, 1, 1)


def window_at(abs_x, abs_y):
    if sys.platform == "darwin":
        target = _macos_window_at(abs_x, abs_y)
    elif os.name == "nt":
        target = _windows_window_at(abs_x, abs_y)
    else:
        target = _linux_window_at(abs_x, abs_y)
    if target:
        set_last_quiet_target(target)
    return target


def _cf():
    path = util.find_library("CoreFoundation") or (
        "/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation"
    )
    return cdll.LoadLibrary(path)


def _cf_str(cf, text):
    cf.CFStringCreateWithCString.argtypes = [c_void_p, c_char_p, c_uint32]
    cf.CFStringCreateWithCString.restype = c_void_p
    return cf.CFStringCreateWithCString(None, text.encode("utf-8"), _CF_UTF8)


def _cf_num(cf, ref, as_int=True):
    if not ref:
        return None
    cf.CFNumberGetValue.argtypes = [c_void_p, c_int32, c_void_p]
    cf.CFNumberGetValue.restype = c_uint32
    if as_int:
        value = c_int32(0)
        if not cf.CFNumberGetValue(ref, _CF_INT, byref(value)):
            return None
        return int(value.value)
    value = c_double(0)
    if not cf.CFNumberGetValue(ref, _CF_DOUBLE, byref(value)):
        return None
    return float(value.value)


def _macos_window_at(abs_x, abs_y):
    cg = _core_graphics()
    cf = _cf()
    k_on_screen = 1
    k_exclude_desktop = 16
    cg.CGWindowListCopyWindowInfo.argtypes = [c_uint32, c_uint32]
    cg.CGWindowListCopyWindowInfo.restype = c_void_p
    info = cg.CGWindowListCopyWindowInfo(k_on_screen | k_exclude_desktop, 0)
    if not info:
        return None
    cf.CFArrayGetCount.argtypes = [c_void_p]
    cf.CFArrayGetCount.restype = c_long
    cf.CFArrayGetValueAtIndex.argtypes = [c_void_p, c_long]
    cf.CFArrayGetValueAtIndex.restype = c_void_p
    cf.CFDictionaryGetValue.argtypes = [c_void_p, c_void_p]
    cf.CFDictionaryGetValue.restype = c_void_p
    cf.CFRelease.argtypes = [c_void_p]
    cf.CFRelease.restype = None
    keys = {
        "bounds": _cf_str(cf, "kCGWindowBounds"),
        "pid": _cf_str(cf, "kCGWindowOwnerPID"),
        "number": _cf_str(cf, "kCGWindowNumber"),
        "layer": _cf_str(cf, "kCGWindowLayer"),
        "x": _cf_str(cf, "X"),
        "y": _cf_str(cf, "Y"),
        "w": _cf_str(cf, "Width"),
        "h": _cf_str(cf, "Height"),
    }
    try:
        count = int(cf.CFArrayGetCount(info))
        for index in range(count):
            item = cf.CFArrayGetValueAtIndex(info, index)
            if not item:
                continue
            layer = _cf_num(cf, cf.CFDictionaryGetValue(item, keys["layer"])) or 0
            if layer >= 25:
                continue
            bounds = cf.CFDictionaryGetValue(item, keys["bounds"])
            if not bounds:
                continue
            x = _cf_num(cf, cf.CFDictionaryGetValue(bounds, keys["x"]), as_int=False)
            y = _cf_num(cf, cf.CFDictionaryGetValue(bounds, keys["y"]), as_int=False)
            width = _cf_num(cf, cf.CFDictionaryGetValue(bounds, keys["w"]), as_int=False)
            height = _cf_num(cf, cf.CFDictionaryGetValue(bounds, keys["h"]), as_int=False)
            if None in (x, y, width, height) or width <= 0 or height <= 0:
                continue
            if not (x <= abs_x < x + width and y <= abs_y < y + height):
                continue
            pid = _cf_num(cf, cf.CFDictionaryGetValue(item, keys["pid"]))
            window_id = _cf_num(cf, cf.CFDictionaryGetValue(item, keys["number"]))
            if not pid:
                continue
            return WindowTarget(pid, window_id or 0, x, y, width, height)
    finally:
        for ref in keys.values():
            if ref:
                cf.CFRelease(ref)
        cf.CFRelease(info)
    return None


class _POINT(Structure):
    _fields_ = [("x", c_int32), ("y", c_int32)]


def _windows_window_at(abs_x, abs_y):
    import ctypes

    user32 = ctypes.windll.user32
    user32.WindowFromPoint.argtypes = [_POINT]
    user32.WindowFromPoint.restype = c_void_p
    hwnd = user32.WindowFromPoint(_POINT(int(abs_x), int(abs_y)))
    if not hwnd:
        return None
    user32.GetWindowThreadProcessId.argtypes = [c_void_p, POINTER(c_uint32)]
    user32.GetWindowThreadProcessId.restype = c_uint32
    pid = c_uint32(0)
    user32.GetWindowThreadProcessId(hwnd, byref(pid))

    class _RECT(Structure):
        _fields_ = [
            ("left", c_int32),
            ("top", c_int32),
            ("right", c_int32),
            ("bottom", c_int32),
        ]

    box = _RECT()
    user32.GetWindowRect.argtypes = [c_void_p, POINTER(_RECT)]
    user32.GetWindowRect.restype = c_int32
    if not user32.GetWindowRect(hwnd, byref(box)):
        return WindowTarget(pid.value, 0, abs_x, abs_y, 1, 1, hwnd=hwnd)
    x, y = int(box.left), int(box.top)
    return WindowTarget(
        pid.value,
        0,
        x,
        y,
        max(1, int(box.right) - x),
        max(1, int(box.bottom) - y),
        hwnd=hwnd,
    )


def _windows_window_for_pid(pid):
    import ctypes

    user32 = ctypes.windll.user32
    found = c_void_p(0)

    @ctypes.WINFUNCTYPE(c_int32, c_void_p, c_void_p)
    def each(hwnd, _lparam):
        proc = c_uint32(0)
        user32.GetWindowThreadProcessId(hwnd, byref(proc))
        if proc.value != pid:
            return 1
        if not user32.IsWindowVisible(hwnd):
            return 1
        found.value = hwnd
        return 0

    user32.EnumWindows(each, 0)
    if not found.value:
        return WindowTarget(pid, 0, 0, 0, 1, 1)
    return WindowTarget(pid, 0, 0, 0, 1, 1, hwnd=found.value)


def _linux_window_at(abs_x, abs_y):
    binary = _which("xdotool")
    if not binary:
        return None
    saved = _run([binary, "getmouselocation", "--shell"])
    if saved is None or saved.returncode != 0:
        return None
    env = {}
    for line in (saved.stdout or b"").decode("utf-8", "replace").splitlines():
        if "=" in line:
            key, value = line.split("=", 1)
            env[key] = value
    _run([binary, "mousemove", "--", str(int(abs_x)), str(int(abs_y))])
    loc = _run([binary, "getmouselocation", "--shell"])
    ox, oy = env.get("X"), env.get("Y")
    if ox is not None and oy is not None:
        _run([binary, "mousemove", "--", ox, oy])
    if loc is None or loc.returncode != 0:
        return None
    found = {}
    for line in (loc.stdout or b"").decode("utf-8", "replace").splitlines():
        if "=" in line:
            key, value = line.split("=", 1)
            found[key] = value
    window = found.get("WINDOW")
    if not window:
        return None
    try:
        wid = int(window)
    except ValueError:
        return None
    geo = _run([binary, "getwindowgeometry", "--shell", str(wid)])
    x = y = 0
    width = height = 1
    if geo is not None and geo.returncode == 0:
        data = {}
        for line in (geo.stdout or b"").decode("utf-8", "replace").splitlines():
            if "=" in line:
                key, value = line.split("=", 1)
                data[key] = value
        try:
            x = int(data.get("X", 0))
            y = int(data.get("Y", 0))
            width = int(data.get("WIDTH", 1))
            height = int(data.get("HEIGHT", 1))
        except ValueError:
            pass
    return WindowTarget(0, wid, x, y, width, height)
