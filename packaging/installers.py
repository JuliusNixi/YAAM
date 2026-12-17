"""Produce a native installer from a clean staging directory."""
from itertools import chain
from pathlib import Path
import plistlib
import shutil
import stat
import subprocess
import sys

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
APP_ID = "com.YAAM.app"


def run(*args, **kwargs):
    subprocess.run(args, check=True, **kwargs)


def check_macos_libraries(binaries):
    # Check actual load commands, not LC_ID_DYLIB. Upstream wheels may
    # contain an absolute build path in their library's own identifier.
    for offset in range(0, len(binaries), 48):
        output = subprocess.check_output(["otool", "-l", *binaries[offset:offset + 48]], text=True)
        command = None
        for line in output.splitlines():
            row = line.strip()
            if row.startswith("cmd "):
                command = row.split()[1]
            if command not in ("LC_LOAD_DYLIB", "LC_LOAD_WEAK_DYLIB", "LC_REEXPORT_DYLIB"):
                continue
            if row.startswith("name "):
                library = row[5:].split(" (offset")[0]
                if not library.startswith(("@", "/usr/lib/", "/System/Library/")):
                    raise RuntimeError(f"Non-portable macOS library reference: {library}")


def macos(bundle, artifacts, version, arch):
    contents = bundle / "Contents"
    resources = contents / "Resources"
    frameworks = contents / "Frameworks"

    def rebrand(app, identifier, main=False):
        plist = app / "Contents/Info.plist"
        info = plistlib.loads(plist.read_bytes())
        name = app.stem.replace("Electron", "YAAM", 1)
        executable = app / "Contents/MacOS" / info.get("CFBundleExecutable", app.stem)
        executable.rename(executable.with_name(name))
        info.update(CFBundleName=name, CFBundleDisplayName=name, CFBundleExecutable=name,
                    CFBundleIdentifier=identifier, CFBundleVersion=version, CFBundleShortVersionString=version)
        if main:
            info.update(CFBundleIconFile="YAAM.icns", NSMicrophoneUsageDescription=
                        "YAAM uses your microphone to transcribe speech into chat messages.")
            info.pop("CFBundleIconName", None)
        plist.write_bytes(plistlib.dumps(info))
        if not main:
            app.rename(app.with_name(name + ".app"))

    rebrand(bundle, APP_ID, True)
    for helper in sorted(frameworks.glob("Electron Helper*.app")):
        suffix = helper.stem.removeprefix("Electron Helper").strip(" ()").lower()
        rebrand(helper, APP_ID + ".helper" + ("." + suffix if suffix else ""))
    shutil.copyfile(ROOT / "src/assets/app-icon/YAAM.icns", resources / "YAAM.icns")
    (resources / "electron.icns").unlink(missing_ok=True)

    def sign(path):
        run("codesign", "--force", "--sign", "-", "--timestamp=none", path,
            stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)

    # Sign from the inside out. Intel Electron also ships unsigned tools
    # inside its frameworks, e.g. app_shim_loader and chrome_crashpad_handler.
    # Preserve valid upstream signatures. The bundle passes below sign each
    # framework's main library and each app's main executable.
    binaries = []
    for file in chain(resources.rglob("*"), frameworks.rglob("*")):
        if file.is_symlink() or not file.is_file():
            continue
        if file.is_relative_to(frameworks) and (file.parent.name == "MacOS" or
                                                 file.parent.parent.name == "Versions"):
            continue
        if file.suffix not in (".node", ".dylib", ".so") and not file.stat().st_mode & stat.S_IXUSR:
            continue
        with file.open("rb") as stream:
            if stream.read(4) not in (b"\xcf\xfa\xed\xfe", b"\xca\xfe\xba\xbe", b"\xca\xfe\xba\xbf"):
                continue
        binaries.append(file)
        if subprocess.run(["codesign", "--verify", file], capture_output=True).returncode:
            sign(file)
    check_macos_libraries(binaries)
    for pattern in ("*.app", "*.framework"):
        for file in sorted(frameworks.glob(pattern)):
            sign(file)
    sign(bundle)
    run("codesign", "--verify", "--deep", "--strict", "--verbose=2", bundle)
    (bundle.parent / "Applications").symlink_to("/Applications", target_is_directory=True)
    dmg = artifacts / f"YAAM-{version}-macOS-{arch}.dmg"
    run("hdiutil", "create", "-volname", f"YAAM {version}", "-srcfolder", bundle.parent,
        "-fs", "HFS+", "-format", "UDZO", "-imagekey", "zlib-level=7", dmg)
    run("hdiutil", "verify", dmg)


def linux(bundle, artifacts, version, arch):
    deb_arch = {"x64": "amd64", "arm64": "arm64"}[arch]
    tree = bundle.parent.parent / "debian"
    for folder in ("DEBIAN", "opt", "usr/bin", "usr/share/applications",
                   "usr/share/icons/hicolor/512x512/apps", "usr/share/doc/yaam"):
        (tree / folder).mkdir(parents=True, exist_ok=True)
    installed = tree / "opt/YAAM"
    bundle.rename(installed)
    (installed / "yaam").chmod(0o755)
    (installed / "chrome-sandbox").chmod(0o4755)
    (tree / "usr/bin/yaam").symlink_to("/opt/YAAM/yaam")
    shutil.copyfile(ROOT / "src/assets/app-icon/yaam-dark-tile.png",
                    tree / "usr/share/icons/hicolor/512x512/apps/yaam.png")
    shutil.copyfile(ROOT / "LICENSE", tree / "usr/share/doc/yaam/copyright")
    (tree / "usr/share/applications/YAAM.desktop").write_text("""[Desktop Entry]
Type=Application
Name=YAAM
Comment=Work with AI agents through their native CLIs
Comment[it]=Lavora con agenti IA tramite le loro CLI native
Exec=/opt/YAAM/yaam
Icon=yaam
StartupWMClass=YAAM
Terminal=false
Categories=Development;IDE;
""", encoding="utf-8")
    size = int(subprocess.check_output(["du", "-sk", str(tree)]).split()[0])
    depends = [
        "libc6 (>= 2.39)", "libstdc++6", "libgcc-s1", "libnss3", "libnspr4", "libatk1.0-0t64",
        "libatk-bridge2.0-0t64", "libcups2t64", "libdbus-1-3", "libdrm2", "libgbm1", "libasound2t64",
        "libgtk-3-0t64", "libglib2.0-0t64", "libx11-6", "libx11-xcb1", "libxcb1", "libxcomposite1",
        "libxdamage1", "libxext6", "libxfixes3", "libxkbcommon0", "libxrandr2", "libxss1", "libxtst6",
        "libnotify4", "libsecret-1-0", "libgomp1", "libarchive13t64", "libcairo2", "libgirepository-1.0-1",
        "gir1.2-gtk-3.0", "gir1.2-webkit2-4.1", "ca-certificates", "xdg-utils", "procps", "pkexec",
    ]
    (tree / "DEBIAN/control").write_text(f"""Package: yaam
Version: {version}
Architecture: {deb_arch}
Section: devel
Priority: optional
Installed-Size: {size}
Maintainer: JuliusNixi <78806318+JuliusNixi@users.noreply.github.com>
Homepage: https://github.com/JuliusNixi/YAAM
Depends: {', '.join(depends)}
Recommends: git
Description: Desktop workspace for AI agents
 Connect native provider CLIs, coordinate work and manage local projects.
""", encoding="utf-8")
    package = artifacts / f"YAAM-{version}-Linux-{deb_arch}.deb"
    run("dpkg-deb", "--root-owner-group", "-Zxz", "-z5", "--build", tree, package)
    run("dpkg-deb", "--info", package)


def windows(bundle, artifacts, version, arch):
    run("pwsh.exe", "-NoProfile", "-NonInteractive", "-File", HERE / "windows.ps1",
        "-Stage", bundle, "-Artifacts", artifacts, "-Version", version)


if __name__ == "__main__":
    try:
        {"darwin": macos, "win32": windows, "linux": linux}[sys.platform](
            Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3], sys.argv[4])
    except subprocess.CalledProcessError as error:
        if error.stderr:
            print(error.stderr.decode(errors="replace"), file=sys.stderr)
        raise
