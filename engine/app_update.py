"""Verify native packages and finish an update after Electron's clean exit.

Executed by the bundled interpreter, never as an engine RPC. Windows uses a
system process for the final step so that Setup can replace Python itself.
"""
import ctypes
import errno
import hashlib
import json
import os
from pathlib import Path
import plistlib
import shutil
import struct
import subprocess
import sys
import time

import psutil


def other_instance(exe, pid):
    # Chromium uses the same executable for its utility processes on Linux
    # and Windows. Do not confuse those with another YAAM main process.
    for proc in psutil.process_iter(["pid", "exe"]):
        if proc.pid == pid or not proc.info["exe"] or Path(proc.info["exe"]) != exe:
            continue
        try:
            if not any(arg.startswith("--type=") for arg in proc.cmdline()):
                return True
        except psutil.NoSuchProcess:
            continue
        except psutil.AccessDenied:
            return True
    return False


def app_version(manifest):
    package = json.loads(manifest.read_bytes())
    if package.get("name") != "YAAM" or package.get("yaamBundledRuntime") is not True:
        raise ValueError("identity")
    return package["version"]


def verify_mac(app, version, arch):
    contents = app / "Contents"
    info = plistlib.loads((contents / "Info.plist").read_bytes())
    if (app.is_symlink() or info.get("CFBundleIdentifier") != "com.YAAM.app"
            or info.get("CFBundleExecutable") != "YAAM" or info.get("CFBundleVersion") != version
            or info.get("CFBundleShortVersionString") != version
            or app_version(contents / "Resources/app/package.json") != version):
        raise ValueError("identity")
    # YAAM ships two thin, 64-bit Mach-O executables. Check the actual CPU
    # type without requiring the user to install Xcode's command line tools.
    cpu = {"arm64": 0x0100000C, "x64": 0x01000007}[arch]
    with (contents / "MacOS/YAAM").open("rb") as stream:
        if stream.read(8) != struct.pack("<II", 0xFEEDFACF, cpu):
            raise ValueError("architecture")
    subprocess.run(["/usr/bin/codesign", "--verify", "--deep", "--strict", app], check=True, timeout=180)


def stage_mac(file, stage, version, arch):
    volume = file.parent / "volume"
    volume.mkdir()
    target = stage / "YAAM.app"
    try:
        subprocess.run(["/usr/bin/hdiutil", "attach", "-readonly", "-nobrowse", "-noautoopen",
                        "-mountpoint", volume, file], check=True, stdout=subprocess.DEVNULL, timeout=180)
        subprocess.run(["/usr/bin/ditto", volume / "YAAM.app", target], check=True, timeout=600)
    finally:
        if os.path.ismount(volume):
            subprocess.run(["/usr/bin/hdiutil", "detach", volume], check=True, stdout=subprocess.DEVNULL, timeout=90)
        volume.rmdir()
    verify_mac(target, version, arch)


def swap_mac(bundle, staged):
    # renamex_np(RENAME_SWAP) is atomic on APFS. Both versions are still
    # present if we need to reverse the exchange after a failed launch.
    rename = ctypes.CDLL(None, use_errno=True).renamex_np
    rename.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint]
    rename.restype = ctypes.c_int
    if rename(os.fsencode(bundle), os.fsencode(staged), 0x00000002) != 0:
        raise OSError(ctypes.get_errno(), "renamex_np")


def verify_linux(file, version, arch):
    fields = subprocess.check_output(["/usr/bin/dpkg-deb", "--show",
        "--showformat=${Package}\\n${Version}\\n${Architecture}\\n", file], text=True, timeout=30)
    if fields.splitlines() != ["yaam", version, {"x64": "amd64", "arm64": "arm64"}[arch]]:
        raise ValueError("identity")


def prepare(pid, exe, file, version, arch, stage):
    if other_instance(exe, pid):
        return "busy"
    if sys.platform == "darwin":
        stage_mac(file, stage, version, arch)
    elif sys.platform == "linux":
        if not all(os.access(binary, os.X_OK) for binary in ("/usr/bin/pkexec", "/usr/bin/apt-get")):
            return "unsupported"
        verify_linux(file, version, arch)
    elif sys.platform == "win32":
        with file.open("rb") as stream:
            if stream.read(2) != b"MZ":
                return "integrity"
    else:
        return "unsupported"
    return "ready"


def install_linux(file, digest):
    with file.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != digest:
            return "install"
    # Only the package manager runs as root. The helper and the replacement
    # app retain the session of the unprivileged user who clicked Update.
    result = subprocess.run(["/usr/bin/pkexec", "--disable-internal-agent", "/usr/bin/apt-get",
                             "-y", "--no-remove", "--no-install-recommends", "install", file],
                            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL)
    if result.returncode == 126:
        return "cancelled"
    return "install" if result.returncode else ""


def relaunch(exe, profile, failure=""):
    env = os.environ.copy()
    if failure:
        env["YAAM_UPDATE_FAILURE"] = failure
    return subprocess.Popen([exe, "--user-data-dir=" + profile], cwd=exe.parent, env=env,
                            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                            start_new_session=True)


def apply(pid, exe, file, version, digest, profile, stage):
    parent = psutil.Process(pid)
    print("ready", flush=True)
    if sys.stdin.readline().strip() != "install":
        return
    mac = sys.platform == "darwin"
    if mac:
        bundle, staged = exe.parents[2], stage / "YAAM.app"
    swapped = False
    keep_backup = False
    try:
        parent.wait(timeout=60)
        if other_instance(exe, pid):
            relaunch(exe, profile, "busy")
            return
        if mac:
            swap_mac(bundle, staged)
            swapped = True
        else:
            failure = install_linux(file, digest)
            if failure:
                relaunch(exe, profile, failure)
                return
            if app_version(exe.parent / "resources/app/package.json") != version:
                raise ValueError("version")
        child = relaunch(exe, profile)
        if mac:
            time.sleep(2)
            if child.poll() not in (0, None):
                raise OSError("launch")
    except psutil.TimeoutExpired:
        return  # The original application did not exit. Never forcibly stop it.
    except Exception:
        if swapped:
            # If even the reverse exchange fails, retain the previous app
            # in its private directory for recovery.
            keep_backup = True
            swap_mac(bundle, staged)
            keep_backup = False
        relaunch(exe, profile, "install")
    finally:
        if mac and not keep_backup:
            shutil.rmtree(stage, ignore_errors=True)
        file.unlink(missing_ok=True)
        file.parent.rmdir()


def main():
    action, pid, exe, file, version, digest, arch, profile, stage = sys.argv[1:]
    pid, exe, file = int(pid), Path(exe), Path(file)
    stage = Path(stage) if stage else None
    if action == "prepare":
        try:
            print(prepare(pid, exe, file, version, arch, stage))
        except (ValueError, KeyError, subprocess.CalledProcessError):
            print("integrity")
        except OSError as error:
            print("space" if error.errno == errno.ENOSPC else "install")
    elif action == "apply" and sys.platform in ("darwin", "linux"):
        apply(pid, exe, file, version, digest, profile, stage)
    else:
        sys.exit(1)


if __name__ == "__main__":
    main()
