import os
import re
import shutil
import subprocess
import sys
from ctypes import (
    POINTER,
    Structure,
    byref,
    c_double,
    c_int32,
    c_uint32,
    cdll,
    util,
)


class Display:
    __slots__ = ("index", "x", "y", "width", "height", "native_id")

    def __init__(self, index, x, y, width, height, native_id=None):
        self.index = index
        self.x = int(x)
        self.y = int(y)
        self.width = int(width)
        self.height = int(height)
        self.native_id = native_id


def list_displays():
    if sys.platform == "darwin":
        displays = _macos_displays()
    elif os.name == "nt":
        displays = _windows_displays()
    else:
        displays = _linux_displays()
    if not displays:
        raise RuntimeError("Could not list displays.")
    return displays


def resolve_point(monitor, x, y):
    displays = list_displays()
    try:
        index = int(monitor)
    except (TypeError, ValueError) as error:
        raise ValueError("Monitor must be an integer starting at 1.") from error
    if index < 1 or index > len(displays):
        raise ValueError(
            f"Monitor {index} does not exist. Connected displays: {len(displays)}."
        )
    display = displays[index - 1]
    try:
        local_x = int(x)
        local_y = int(y)
    except (TypeError, ValueError) as error:
        raise ValueError("x and y must be integers.") from error
    if local_x < 0:
        local_x = 0
    if local_y < 0:
        local_y = 0
    if local_x > display.width - 1:
        local_x = display.width - 1
    if local_y > display.height - 1:
        local_y = display.height - 1
    return display, local_x, local_y, display.x + local_x, display.y + local_y


def _run(argv, **kwargs):
    try:
        return subprocess.run(
            argv, capture_output=True, timeout=kwargs.pop("timeout", 20), **kwargs
        )
    except (OSError, subprocess.TimeoutExpired):
        return None


def _which(name):
    return shutil.which(name)


class _CGPoint(Structure):
    _fields_ = [("x", c_double), ("y", c_double)]


class _CGSize(Structure):
    _fields_ = [("width", c_double), ("height", c_double)]


class _CGRect(Structure):
    _fields_ = [("origin", _CGPoint), ("size", _CGSize)]


def _core_graphics():
    path = util.find_library("CoreGraphics") or (
        "/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics"
    )
    return cdll.LoadLibrary(path)


def _macos_displays():
    cg = _core_graphics()
    max_count = 16
    ids = (c_uint32 * max_count)()
    count = c_uint32(0)
    cg.CGGetActiveDisplayList.argtypes = [c_uint32, POINTER(c_uint32), POINTER(c_uint32)]
    cg.CGGetActiveDisplayList.restype = c_int32
    if cg.CGGetActiveDisplayList(max_count, ids, byref(count)) != 0 or count.value < 1:
        return []
    cg.CGDisplayBounds.argtypes = [c_uint32]
    cg.CGDisplayBounds.restype = _CGRect
    cg.CGMainDisplayID.restype = c_uint32
    main_id = cg.CGMainDisplayID()
    main = cg.CGDisplayBounds(main_id)
    main_height = main.size.height
    displays = []
    for index in range(count.value):
        did = ids[index]
        rect = cg.CGDisplayBounds(did)
        width = int(rect.size.width)
        height = int(rect.size.height)
        origin_x = int(rect.origin.x)
        # Quartz Y origin is the bottom-left of the main display.
        origin_y = int(main_height - (rect.origin.y + rect.size.height))
        displays.append(
            Display(index + 1, origin_x, origin_y, width, height, native_id=int(did))
        )
    return displays


def _windows_displays():
    script = r"""
Add-Type -AssemblyName System.Windows.Forms
foreach ($s in [System.Windows.Forms.Screen]::AllScreens) {
  $b = $s.Bounds
  Write-Output ("{0},{1},{2},{3}" -f $b.X, $b.Y, $b.Width, $b.Height)
}
"""
    result = _run(
        [
            "powershell",
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            script,
        ]
    )
    if result is None or result.returncode != 0:
        return []
    displays = []
    for line in (result.stdout or b"").decode("utf-8", "replace").splitlines():
        parts = [item.strip() for item in line.split(",")]
        if len(parts) != 4:
            continue
        try:
            x, y, width, height = (int(item) for item in parts)
        except ValueError:
            continue
        if width > 0 and height > 0:
            displays.append(Display(len(displays) + 1, x, y, width, height))
    return displays


def _linux_displays():
    binary = _which("xrandr")
    if not binary:
        return []
    result = _run([binary, "--listactivemonitors"])
    if result is None or result.returncode != 0:
        return []
    displays = []
    for line in (result.stdout or b"").decode("utf-8", "replace").splitlines():
        match = re.search(r"(\d+)/\d+x(\d+)/\d+\+(\d+)\+(\d+)", line)
        if not match:
            continue
        width, height, x, y = (int(match.group(i)) for i in range(1, 5))
        if width > 0 and height > 0:
            displays.append(Display(len(displays) + 1, x, y, width, height))
    return displays
