import os
import shutil
import subprocess
import sys
import time
from ctypes import (
    POINTER,
    Structure,
    byref,
    c_int32,
    c_uint32,
    c_void_p,
    cdll,
    util,
)

from engine.displays import _CGPoint, _core_graphics, _run, _which, resolve_point
from engine.window_at import window_at


def move_mouse(monitor, x, y, click=None, quiet=False):
    button = _parse_click(click)
    display, local_x, local_y, abs_x, abs_y = resolve_point(monitor, x, y)
    if quiet:
        return _quiet_mouse(display, local_x, local_y, abs_x, abs_y, button)
    if sys.platform == "darwin":
        _macos_move(display, local_x, local_y, abs_x, abs_y, button)
    elif os.name == "nt":
        _windows_move(abs_x, abs_y, button)
    else:
        _linux_move(abs_x, abs_y, button)
    action = "moved"
    if button == "left":
        action = "moved and left-clicked"
    elif button == "right":
        action = "moved and right-clicked"
    return (
        f"Mouse {action} on monitor {display.index} "
        f"at ({local_x}, {local_y}) "
        f"[{display.width}x{display.height}]."
    )


def _quiet_mouse(display, local_x, local_y, abs_x, abs_y, button):
    target = window_at(abs_x, abs_y)
    if sys.platform == "darwin":
        ok = _macos_quiet_click(abs_x, abs_y, button, target)
    elif os.name == "nt":
        ok = _windows_quiet_click(abs_x, abs_y, button, target)
    else:
        ok = _linux_quiet_click(abs_x, abs_y, button, target)
    if not ok:
        raise RuntimeError(
            "Could not click without moving the cursor. "
            "No window was found at that point, or the app ignored the event."
        )
    action = "aimed"
    if button == "left":
        action = "left-clicked"
    elif button == "right":
        action = "right-clicked"
    pid = f" pid={target.pid}" if target and target.pid else ""
    return (
        f"Mouse {action} quietly on monitor {display.index} "
        f"at ({local_x}, {local_y}){pid} without moving the user's cursor."
    )


def _parse_click(click):
    if click is None:
        return None
    text = str(click).strip().lower()
    if text in ("", "none", "move"):
        return None
    if text in ("left", "l", "primary", "click"):
        return "left"
    if text in ("right", "r", "secondary"):
        return "right"
    raise ValueError("click must be left, right, or omitted.")


def _macos_move(display, local_x, local_y, abs_x, abs_y, button):
    cg = _core_graphics()
    k_hid = c_uint32(0)
    k_move = c_uint32(5)
    k_left_down = c_uint32(1)
    k_left_up = c_uint32(2)
    k_right_down = c_uint32(3)
    k_right_up = c_uint32(4)
    k_left_button = c_uint32(0)
    k_right_button = c_uint32(1)
    cg.CGDisplayMoveCursorToPoint.argtypes = [c_uint32, _CGPoint]
    cg.CGDisplayMoveCursorToPoint.restype = c_int32
    if display.native_id is not None:
        err = cg.CGDisplayMoveCursorToPoint(
            c_uint32(display.native_id), _CGPoint(float(local_x), float(local_y))
        )
        if err != 0:
            raise RuntimeError("Could not move the mouse.")
    point = _CGPoint(float(abs_x), float(abs_y))
    cg.CGEventCreateMouseEvent.argtypes = [c_void_p, c_uint32, _CGPoint, c_uint32]
    cg.CGEventCreateMouseEvent.restype = c_void_p
    cg.CGEventPost.argtypes = [c_uint32, c_void_p]
    cg.CGEventPost.restype = None
    cf_path = util.find_library("CoreFoundation") or (
        "/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation"
    )
    cf = cdll.LoadLibrary(cf_path)
    cf.CFRelease.argtypes = [c_void_p]
    cf.CFRelease.restype = None
    moved = cg.CGEventCreateMouseEvent(None, k_move, point, k_left_button)
    if moved:
        cg.CGEventPost(k_hid, moved)
        cf.CFRelease(moved)
    if not button:
        return
    down_type = k_left_down if button == "left" else k_right_down
    up_type = k_left_up if button == "left" else k_right_up
    btn = k_left_button if button == "left" else k_right_button
    down = cg.CGEventCreateMouseEvent(None, down_type, point, btn)
    up = cg.CGEventCreateMouseEvent(None, up_type, point, btn)
    if not down or not up:
        raise RuntimeError("Could not click the mouse.")
    cg.CGEventPost(k_hid, down)
    time.sleep(0.02)
    cg.CGEventPost(k_hid, up)
    cf.CFRelease(down)
    cf.CFRelease(up)


def _windows_move(abs_x, abs_y, button):
    import ctypes

    user32 = ctypes.windll.user32
    if not user32.SetCursorPos(int(abs_x), int(abs_y)):
        raise RuntimeError("Could not move the mouse.")
    if not button:
        return
    down, up = (0x0002, 0x0004) if button == "left" else (0x0008, 0x0010)
    user32.mouse_event(down, 0, 0, 0, 0)
    time.sleep(0.02)
    user32.mouse_event(up, 0, 0, 0, 0)


def _linux_move(abs_x, abs_y, button):
    if _which("xdotool"):
        result = _run(
            ["xdotool", "mousemove", "--", str(int(abs_x)), str(int(abs_y))]
        )
        if result is None or result.returncode != 0:
            err = (
                (result.stderr or b"").decode("utf-8", "replace").strip()
                if result
                else ""
            )
            raise RuntimeError(err or "Could not move the mouse.")
        if button:
            code = "1" if button == "left" else "3"
            result = _run(["xdotool", "click", "--clearmodifiers", code])
            if result is None or result.returncode != 0:
                err = (
                    (result.stderr or b"").decode("utf-8", "replace").strip()
                    if result
                    else ""
                )
                raise RuntimeError(err or "Could not click the mouse.")
        return
    if _which("ydotool"):
        result = _run(
            [
                "ydotool",
                "mousemove",
                "--absolute",
                "-x",
                str(int(abs_x)),
                "-y",
                str(int(abs_y)),
            ]
        )
        if result is None or result.returncode != 0:
            err = (
                (result.stderr or b"").decode("utf-8", "replace").strip()
                if result
                else ""
            )
            raise RuntimeError(err or "Could not move the mouse.")
        if button:
            code = "0xC0" if button == "left" else "0xC1"
            result = _run(["ydotool", "click", code])
            if result is None or result.returncode != 0:
                err = (
                    (result.stderr or b"").decode("utf-8", "replace").strip()
                    if result
                    else ""
                )
                raise RuntimeError(err or "Could not click the mouse.")
        return
    raise RuntimeError(
        "Could not move the mouse. On Linux install xdotool (X11) or ydotool (Wayland)."
    )


def _quartz_point(abs_x, abs_y):
    cg = _core_graphics()
    cg.CGMainDisplayID.restype = c_uint32
    cg.CGDisplayBounds.argtypes = [c_uint32]
    from engine.displays import _CGRect

    cg.CGDisplayBounds.restype = _CGRect
    main = cg.CGDisplayBounds(cg.CGMainDisplayID())
    return _CGPoint(float(abs_x), float(main.size.height - abs_y))


def _macos_quiet_click(abs_x, abs_y, button, target):
    if not target or not target.pid:
        return False
    cg = _core_graphics()
    k_left_down = c_uint32(1)
    k_left_up = c_uint32(2)
    k_right_down = c_uint32(3)
    k_right_up = c_uint32(4)
    k_move = c_uint32(5)
    k_left_button = c_uint32(0)
    k_right_button = c_uint32(1)
    k_window = 55
    k_window_handle = 56
    k_subtype = 7
    point = _quartz_point(abs_x, abs_y)
    cg.CGEventCreateMouseEvent.argtypes = [c_void_p, c_uint32, _CGPoint, c_uint32]
    cg.CGEventCreateMouseEvent.restype = c_void_p
    cg.CGEventSetIntegerValueField.argtypes = [c_void_p, c_uint32, c_int32]
    cg.CGEventSetIntegerValueField.restype = None
    cg.CGEventPostToPid.argtypes = [c_int32, c_void_p]
    cg.CGEventPostToPid.restype = None
    cf_path = util.find_library("CoreFoundation") or (
        "/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation"
    )
    cf = cdll.LoadLibrary(cf_path)
    cf.CFRelease.argtypes = [c_void_p]
    cf.CFRelease.restype = None
    pid = c_int32(int(target.pid))
    wid = int(target.window_id or 0)

    def post(kind, btn):
        event = cg.CGEventCreateMouseEvent(None, kind, point, btn)
        if not event:
            return False
        if wid:
            cg.CGEventSetIntegerValueField(event, c_uint32(k_window), c_int32(wid))
            cg.CGEventSetIntegerValueField(
                event, c_uint32(k_window_handle), c_int32(wid)
            )
        cg.CGEventSetIntegerValueField(event, c_uint32(k_subtype), c_int32(3))
        cg.CGEventPostToPid(pid, event)
        cf.CFRelease(event)
        return True

    if not post(k_move, k_left_button):
        return False
    if not button:
        return True
    down_type = k_left_down if button == "left" else k_right_down
    up_type = k_left_up if button == "left" else k_right_up
    btn = k_left_button if button == "left" else k_right_button
    if not post(down_type, btn):
        return False
    time.sleep(0.02)
    return post(up_type, btn)


def _windows_quiet_click(abs_x, abs_y, button, target):
    if not target or not target.hwnd:
        return False
    import ctypes

    user32 = ctypes.windll.user32

    class _POINT(Structure):
        _fields_ = [("x", c_int32), ("y", c_int32)]

    point = _POINT(int(abs_x), int(abs_y))
    user32.ScreenToClient.argtypes = [c_void_p, POINTER(_POINT)]
    user32.ScreenToClient.restype = c_int32
    user32.ScreenToClient(target.hwnd, byref(point))
    packed = c_uint32((int(point.y) << 16) | (int(point.x) & 0xFFFF))
    user32.PostMessageW.argtypes = [c_void_p, c_uint32, c_uint32, c_uint32]
    user32.PostMessageW.restype = c_int32
    if not button:
        return True
    if button == "left":
        down, up, extra = 0x0201, 0x0202, 0x0001
    else:
        down, up, extra = 0x0204, 0x0205, 0x0002
    user32.PostMessageW(target.hwnd, down, extra, packed)
    time.sleep(0.02)
    user32.PostMessageW(target.hwnd, up, 0, packed)
    return True


def _linux_quiet_click(abs_x, abs_y, button, target):
    binary = _which("xdotool")
    if target and target.window_id and button and binary:
        code = "1" if button == "left" else "3"
        result = _run(
            [
                binary,
                "click",
                "--window",
                str(int(target.window_id)),
                "--clearmodifiers",
                code,
            ]
        )
        if result is not None and result.returncode == 0:
            return True
    if not button:
        return bool(target)
    saved = None
    if binary:
        saved = _run([binary, "getmouselocation", "--shell"])
    _linux_move(abs_x, abs_y, button)
    if saved is not None and saved.returncode == 0:
        env = {}
        for line in (saved.stdout or b"").decode("utf-8", "replace").splitlines():
            if "=" in line:
                key, value = line.split("=", 1)
                env[key] = value
        ox, oy = env.get("X"), env.get("Y")
        if ox is not None and oy is not None:
            _run([binary, "mousemove", "--", ox, oy])
    return True
