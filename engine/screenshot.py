import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path


def capture_displays():
    folder = Path(tempfile.mkdtemp(prefix="YAAM-shot-"))
    try:
        if sys.platform == "darwin":
            paths = _capture_macos(folder)
        elif os.name == "nt":
            paths = _capture_windows(folder)
        else:
            paths = _capture_linux(folder)
        images = []
        for path in paths:
            if not path.is_file():
                continue
            try:
                data = path.read_bytes()
            except OSError:
                continue
            if data:
                images.append(data)
        return images
    finally:
        shutil.rmtree(folder, ignore_errors=True)


def save_display_images(images, dest):
    text = str(dest or "").strip()
    if not text:
        raise ValueError("No path configured.")
    if "{{" in text:
        raise ValueError("Could not write the screenshot.")
    path = Path(text).expanduser()
    if not path.is_absolute():
        path = Path.cwd() / path
    try:
        path = path.resolve()
    except OSError as error:
        raise OSError("Could not write the screenshot.") from error
    payloads = [item for item in images if isinstance(item, (bytes, bytearray)) and item]
    if not payloads:
        raise ValueError("No screenshot to save.")
    as_dir = path.is_dir() or text.endswith(("/", "\\"))
    if as_dir:
        path.mkdir(parents=True, exist_ok=True)
        dests = [path / f"display-{index}.png" for index in range(1, len(payloads) + 1)]
    else:
        if path.suffix.lower() != ".png":
            path = path.with_suffix(".png")
        path.parent.mkdir(parents=True, exist_ok=True)
        if len(payloads) == 1:
            dests = [path]
        else:
            dests = [path]
            for index in range(2, len(payloads) + 1):
                dests.append(path.with_name(f"{path.stem}-{index}{path.suffix}"))
    written = []
    for dest_path, data in zip(dests, payloads):
        dest_path.write_bytes(bytes(data))
        written.append(dest_path)
    return written


def _run(argv, **kwargs):
    try:
        return subprocess.run(
            argv,
            capture_output=True,
            timeout=kwargs.pop("timeout", 60),
            **kwargs,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None


def _capture_macos(folder):
    paths = []
    for index in range(1, 17):
        dest = folder / f"display-{index}.png"
        result = _run(["screencapture", "-x", "-D", str(index), str(dest)])
        if (
            result is None
            or result.returncode != 0
            or not dest.is_file()
            or dest.stat().st_size == 0
        ):
            dest.unlink(missing_ok=True)
            if index == 1:
                fallback = folder / "display-1.png"
                result = _run(["screencapture", "-x", str(fallback)])
                if (
                    result is not None
                    and result.returncode == 0
                    and fallback.is_file()
                    and fallback.stat().st_size
                ):
                    paths.append(fallback)
            break
        paths.append(dest)
    return paths


def _capture_windows(folder):
    script = r"""
Add-Type -AssemblyName System.Windows.Forms,System.Drawing
$dir = $env:YAAM_SHOT_DIR
$i = 0
foreach ($s in [System.Windows.Forms.Screen]::AllScreens) {
  $b = $s.Bounds
  $bmp = New-Object System.Drawing.Bitmap ([int]$b.Width), ([int]$b.Height)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.CopyFromScreen(
    [System.Drawing.Point]::new($b.X, $b.Y),
    [System.Drawing.Point]::Empty,
    $b.Size
  )
  $path = Join-Path $dir ("display-{0}.png" -f $i)
  $bmp.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
  $g.Dispose()
  $bmp.Dispose()
  $i++
}
"""
    env = os.environ.copy()
    env["YAAM_SHOT_DIR"] = str(folder)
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
        timeout=90,
    )
    if result is None or result.returncode != 0:
        return []
    return sorted(folder.glob("display-*.png"))


def _which(name):
    return shutil.which(name)


def _xrandr_monitors():
    binary = _which("xrandr")
    if not binary:
        return []
    result = _run([binary, "--listactivemonitors"])
    if result is None or result.returncode != 0:
        return []
    monitors = []
    for line in (result.stdout or b"").decode("utf-8", "replace").splitlines():
        match = re.search(
            r"(\d+)/\d+x(\d+)/\d+\+(\d+)\+(\d+)", line
        )
        if not match:
            continue
        width, height, x, y = (int(match.group(i)) for i in range(1, 5))
        if width > 0 and height > 0:
            monitors.append((width, height, x, y))
    return monitors


def _capture_geometry(folder, geometry, index):
    dest = folder / f"display-{index}.png"
    geom = f"{geometry[0]}x{geometry[1]}+{geometry[2]}+{geometry[3]}"
    for argv in (
        ["maim", "-g", geom, str(dest)],
        ["import", "-silent", "-window", "root", "-crop", geom, str(dest)],
        ["scrot", "-a", f"{geometry[2]},{geometry[3]},{geometry[0]},{geometry[1]}", str(dest)],
    ):
        if not _which(argv[0]):
            continue
        result = _run(argv)
        if (
            result is not None
            and result.returncode == 0
            and dest.is_file()
            and dest.stat().st_size
        ):
            return dest
        dest.unlink(missing_ok=True)
    return None


def _capture_whole_desktop(folder):
    dest = folder / "display-1.png"
    commands = []
    if _which("grim"):
        commands.append(["grim", str(dest)])
    if _which("gnome-screenshot"):
        commands.append(["gnome-screenshot", "-f", str(dest)])
    if _which("spectacle"):
        commands.append(["spectacle", "-b", "-n", "-o", str(dest)])
    if _which("maim"):
        commands.append(["maim", str(dest)])
    if _which("scrot"):
        commands.append(["scrot", str(dest)])
    if _which("import"):
        commands.append(["import", "-silent", "-window", "root", str(dest)])
    if _which("xfce4-screenshooter"):
        commands.append(["xfce4-screenshooter", "-f", "-s", str(dest)])
    for argv in commands:
        result = _run(argv)
        if (
            result is not None
            and result.returncode == 0
            and dest.is_file()
            and dest.stat().st_size
        ):
            return [dest]
        dest.unlink(missing_ok=True)
    return []


def _capture_linux(folder):
    monitors = _xrandr_monitors()
    if len(monitors) > 1:
        paths = []
        for index, geom in enumerate(monitors, start=1):
            captured = _capture_geometry(folder, geom, index)
            if captured:
                paths.append(captured)
        if paths:
            return paths
    return _capture_whole_desktop(folder)
