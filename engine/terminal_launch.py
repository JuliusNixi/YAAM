"""Portable launch plans for the interactive terminals in Code and Chat."""
import ntpath
import os
import posixpath
import re
import sys
from pathlib import Path

from engine import shells

RUNNERS = {"python": "Python", "c": "C", "node": "Node.js"}


def extras(platform=None, env=None):
    platform = platform or sys.platform
    env = os.environ if env is None else env
    if platform == "win32":
        programs = [env[k] for k in ("ProgramFiles", "ProgramFiles(x86)", "ProgramW6432") if env.get(k)]
        extra = [ntpath.join(p, "Git", "bin", "bash.exe") for p in programs]
        local = env.get("LOCALAPPDATA") or env.get("LocalAppData")
        if local:
            extra.append(ntpath.join(local, "Programs", "Git", "bin", "bash.exe"))
        windows = env.get("SystemRoot") or "C:\\Windows"
        return [["gitbash", "Git Bash", extra], ["wsl", "WSL", [ntpath.join(windows, "System32", "wsl.exe"), "wsl.exe"]]]
    return [["fish", "fish", ["/usr/bin/fish", "/usr/local/bin/fish", "/opt/homebrew/bin/fish", "fish"]]]


def arguments(id, platform=None):
    platform = platform or sys.platform
    if platform == "darwin" and id in ("zsh", "bash", "fish", "sh"):
        return ["-l"]
    if id in ("powershell", "pwsh"):
        return ["-NoLogo"]
    return ["--login", "-i"] if id == "gitbash" else []


def catalog(base=None, additional=None, platform=None, preferredShell=None):
    platform = platform or sys.platform
    if base is None:
        base = shells.list_shells()
    if not isinstance(base, dict):
        base = {}
    rows = []
    for item in base.get("shells") or []:
        if isinstance(item, dict) and isinstance(item.get("id"), str) and shells.SHELL_ID.fullmatch(item["id"]) and item.get("path"):
            rows.append(dict(id=item["id"], name=item.get("name") or item["id"], path=item["path"]))
    if additional is None:
        additional = [dict(id=id, name=name, path=shells._resolve(candidates)) for id, name, candidates in extras(platform)]
    for item in additional:
        if item.get("path") and all(other["id"] != item.get("id") for other in rows):
            rows.append(item)
    default = base.get("default")
    if platform != "win32":
        own = posixpath.basename(os.environ.get("SHELL", "") if preferredShell is None else preferredShell).lower()
        if any(item["id"] == own for item in rows):
            default = own
    if not any(row["id"] == default for row in rows):
        default = rows[0]["id"] if rows else ""
    return dict(ok=bool(rows), default=default, shells=[dict(row, default=row["id"] == default) for row in rows])


def interactive_catalog():
    """Include the actual login shell, even when it is outside the usual catalog."""
    choices = catalog()
    if os.name == "nt":
        preferred = os.environ.get("COMSPEC", "")
    else:
        preferred = os.environ.get("SHELL", "")
        if not (os.path.isabs(preferred) and shells._executable(preferred)):
            import pwd
            try:
                preferred = pwd.getpwuid(os.getuid()).pw_shell
            except (KeyError, OSError):
                preferred = ""
    if os.path.isabs(preferred) and shells._executable(preferred):
        basename = os.path.basename(preferred)
        sid = basename.lower().removesuffix(".exe")
        if not shells.SHELL_ID.fullmatch(sid):
            sid = "system"
        rows = choices["shells"]
        # A custom COMSPEC should not overshadow an explicit request for cmd.
        if os.name == "nt" and sid != "cmd":
            cmd = ntpath.join(os.environ.get("SystemRoot") or r"C:\Windows", "System32", "cmd.exe")
            for row in rows:
                if row["id"] == "cmd" and shells._executable(cmd):
                    row["path"] = cmd
        matching = next((row for row in rows if row["id"] == sid), None)
        if matching:
            matching["path"] = preferred
        else:
            rows.append(dict(id=sid, name=basename, path=preferred))
        choices.update(ok=True, default=sid)
        for row in rows:
            row["default"] = row["id"] == sid
    return choices


def starting_folder(project, wanted, home):
    paths = []
    if isinstance(wanted, str) and wanted and len(wanted) <= 4096:
        absolute = os.path.abspath(os.path.join(project, wanted))
        if os.path.isabs(wanted) or os.path.commonpath([project, absolute]) == project:
            paths.append(absolute)
    for directory in [*paths, os.path.join(project, "codebase"), project, home]:
        if os.path.isdir(directory):
            return directory
    return home


def prepare(project, options=None, catalogOverride=None, platform=None, home=None, locale="", localeInstalled=None, languageSet=None):
    platform = platform or sys.platform
    options = options or {}
    requested = [language for language in RUNNERS if language + "File" in options]
    if not project or len(requested) > 1:
        return dict(ok=False, errorKey="The terminal could not be started.")
    build = None
    if requested:
        # A shell never needs the editor, codebase or knowledge-base stack.
        from engine import workspace_settings
        language = requested[0]
        try:
            program = workspace_settings.prepare(project, language, options[language + "File"])
        except (ValueError, OSError) as error:
            return dict(ok=False, errorKey=str(error))
        shell = dict(id=language, name=RUNNERS[language], path=program["executable"])
        cwd, args = program["cwd"], program["args"]
        if language == "c":
            build = program
    else:
        choices = catalog() if catalogOverride is None else catalogOverride
        rows = choices.get("shells") or []
        if not rows:
            return dict(ok=False, errorKey="No shell was found.")
        shell = next((row for row in rows if row["id"] == options.get("shell")), None)
        shell = shell or next((row for row in rows if row.get("default")), rows[0])
        args = arguments(shell["id"], platform)
        cwd = starting_folder(os.path.abspath(project), options.get("cwd"), home or str(Path.home()))
    env = dict(TERM="xterm-256color", COLORTERM="truecolor", TERM_PROGRAM="YAAM")
    if languageSet is None:
        languageSet = any(os.environ.get(k) for k in ("LANG", "LC_ALL", "LC_CTYPE"))
    if platform != "win32" and not languageSet:
        match = re.fullmatch(r"([a-z]{2,3})[-_]([A-Za-z]{2})", locale or "")
        candidate = match[1].lower() + "_" + match[2].upper() + ".UTF-8" if match else ""
        if platform == "linux":
            env["LANG"] = "C.UTF-8"
        elif candidate and (localeInstalled if localeInstalled is not None else (Path("/usr/share/locale") / candidate).is_dir()):
            env["LANG"] = candidate
        else:
            env["LANG"] = "en_US.UTF-8"
    def size(key, maximum, default):
        value = options.get(key)
        return value if type(value) is int and 0 < value <= maximum else default
    return dict(ok=True, persistent=not requested, shell=shell, cwd=cwd, args=args, build=build, cols=size("cols", 1000, 80), rows=size("rows", 500, 24),
                env=env, unset=["ELECTRON_RUN_AS_NODE"])


def current_directory(pid):
    import psutil
    try:
        return psutil.Process(pid).cwd() if type(pid) is int and pid > 0 else None
    except (psutil.Error, OSError):
        return None


METHODS = {"terminal.extraShells": extras, "terminal.arguments": arguments, "terminal.shells": catalog,
           "terminal.prepare": prepare, "terminal.cwd": current_directory}
