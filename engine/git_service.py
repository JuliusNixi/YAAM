"""Git operations for a project's codebase. Only named operations cross the UI boundary."""
import os
import re
import shutil
import subprocess
import sys
import tempfile
from functools import lru_cache
from pathlib import Path, PureWindowsPath

from engine.codebase import relative

FAILED = "The Git command failed."
MISSING = "Git is not installed."
REPOSITORY = "There is no Git repository in the codebase folder."
BAD_PATH = "Could not open the file."
BAD_BRANCH = "The branch name is not valid."
HASH = re.compile("[0-9a-f]{4,40}")
FIELD, RECORD = "\x1f", "\x1e"
LOG_FORMAT = FIELD.join(("%H", "%h", "%P", "%an", "%ae", "%aI", "%D", "%s")) + RECORD
REF_FORMAT = "%1f".join("%(" + field + ")" for field in (
    "refname", "refname:short", "objectname:short", "upstream:short", "upstream:track", "HEAD", "committerdate:iso-strict", "subject"))
SIMPLE = {"stageAll": ["add", "-A", "--", "."], "stashPop": ["stash", "pop"],
          "abortMerge": ["merge", "--abort"], "pull": ["pull"], "fetch": ["fetch", "--all", "--prune"]}


def refs(text):
    result = []
    for name in (part.strip() for part in text.split(", ")):
        if not name:
            continue
        if name == "HEAD" or name.startswith("HEAD -> "):
            kind, name = "head", name.removeprefix("HEAD -> ")
        elif name.startswith("tag: "):
            kind, name = "tag", name[5:]
        else:
            kind = "remote" if "/" in name else "branch"
        result.append({"kind": kind, "name": name})
    return result


def log_rows(text):
    rows = []
    for record in text.split(RECORD):
        fields = record.lstrip("\n").split(FIELD)
        if len(fields) < 8 or not HASH.fullmatch(fields[0]):
            continue
        sha, short, parents, author, email, date, marks, subject = fields[:8]
        rows.append(dict(hash=sha, short=short, parents=parents.split(), author=author, email=email,
                         date=date, refs=refs(marks), subject=subject[:1000]))
    return rows


def branches(text):
    result = {"local": [], "remote": []}
    for line in text.splitlines():
        parts = line.split(FIELD)
        if len(parts) < 8:
            continue
        ref, name, oid, upstream, track, head, date, subject = parts[:8]
        item = dict(name=name, oid=oid, date=date, subject=subject)
        if ref.startswith("refs/heads/"):
            counts = dict(re.findall(r"(ahead|behind) (\d+)", track))
            result["local"].append(dict(item, upstream=upstream, current=head == "*", gone="[gone]" in track,
                                        ahead=int(counts.get("ahead", 0)), behind=int(counts.get("behind", 0))))
        elif ref.startswith("refs/remotes/") and not ref.endswith("/HEAD"):
            remote, _, branch = name.partition("/")
            result["remote"].append(dict(item, remote=remote, branch=branch))
    return result


def remotes(text):
    found = {}
    for name, url in re.findall(r"^(\S+)\t(.*) \((?:fetch|push)\)$", text, re.M):
        found.setdefault(name, {"name": name, "url": url})
    return list(found.values())


def changed_files(text):
    parts = iter(text.split("\0"))
    files = []
    for code in parts:
        if code:
            entry = {"status": code[0], "path": next(parts, "")}
            if code[0] in ("R", "C"):
                entry.update(origPath=entry["path"], path=next(parts, ""))
            files.append(entry)
    return files


def status(text):
    branch = dict(name="", detached=False, initial=False, oid="", upstream="", ahead=0, behind=0)
    result = dict(branch=branch, staged=[], unstaged=[], conflicts=[], truncated=False)
    parts = iter(text.split("\0"))
    count = 0

    def add(group, **entry):
        nonlocal count
        count += 1
        if count <= 3000:
            result[group].append(entry)
        else:
            result["truncated"] = True

    for line in parts:
        if line.startswith("# "):
            key, _, value = line[2:].partition(" ")
            if key == "branch.oid":
                branch.update(initial=value == "(initial)", oid="" if value == "(initial)" else value)
            elif key == "branch.head":
                branch.update(detached=value == "(detached)", name="" if value == "(detached)" else value)
            elif key == "branch.upstream":
                branch["upstream"] = value
            elif key == "branch.ab":
                ab = re.fullmatch(r"\+(\d+) -(\d+)", value)
                if ab:
                    branch.update(ahead=int(ab[1]), behind=int(ab[2]))
        elif line.startswith("? "):
            add("unstaged", path=line[2:], status="U", untracked=True)
        elif line.startswith(("u ", "1 ", "2 ")):
            kind = line[0]
            last = {"1": 8, "2": 9, "u": 10}[kind]
            fields = line.split(" ", last)
            if len(fields) <= last or len(fields[1]) != 2:
                continue
            code, name = fields[1], fields[-1]
            if kind == "u":
                add("conflicts", path=name, code=code, status="!")
                continue
            orig = next(parts, "") if kind == "2" else ""
            if code[0] != ".":
                add("staged", path=name, status=code[0], **({"origPath": orig} if orig else {}))
            if code[1] != ".":
                add("unstaged", path=name, status=code[1])
    return result


def candidates(platform, env):
    candidates = ["git"]
    if platform == "win32":
        for key in ("ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "LOCALAPPDATA"):
            if env.get(key):
                base = PureWindowsPath(env[key])
                if key == "LOCALAPPDATA":
                    base /= "Programs"
                candidates.extend(str(base / "Git" / sub / "git.exe") for sub in ("cmd", "bin"))
    else:
        candidates.extend(("/opt/homebrew/bin/git", "/usr/local/bin/git", "/usr/bin/git"))
    return candidates


@lru_cache(maxsize=1)
def executable():
    for name in candidates(sys.platform, os.environ):
        candidate = shutil.which(name)
        if candidate:
            if sys.platform == "darwin" and candidate == "/usr/bin/git":
                if subprocess.run(["xcode-select", "-p"], capture_output=True, timeout=3).returncode:
                    continue
            return candidate
    return None


def _fail(key):
    return {"ok": False, "errorKey": key}


def _paths(values):
    if not isinstance(values, list) or not 0 < len(values) <= 3000:
        raise ValueError(BAD_PATH)
    paths = []
    for value in values:
        try:
            clean = relative(value)
        except ValueError:
            clean = ""
        if not clean:
            raise ValueError(BAD_PATH)
        paths.append(clean)
    return paths


class Repository:
    def __init__(self, folder, binary, env):
        self.folder = folder
        self.binary = binary
        self.env = {**os.environ, **env, "GIT_TERMINAL_PROMPT": "0", "LC_ALL": "C",
                    "GIT_OPTIONAL_LOCKS": "0"}
        if not self.env.get("GIT_SSH"):
            self.env.setdefault("GIT_SSH_COMMAND", "ssh -o BatchMode=yes")

    def run(self, args, *, input=None, raw=False):
        # Bound resident memory even for binary blobs and long diagnostics.
        with tempfile.TemporaryFile() as out, tempfile.TemporaryFile() as err:
            command = ["--literal-pathspecs", *args] if args[0] in ("add", "restore", "rm", "clean") else args
            proc = subprocess.run([self.binary, *command], cwd=self.folder, env=self.env,
                                  input=input.encode() if input is not None else b"", stdout=out,
                                  stderr=err, timeout=180 if args[0] in ("push", "pull", "fetch") else 60)
            if out.tell() > (10 if raw else 64) * 1024 * 1024:
                raise ValueError("The file is too large to open in the editor.")
            out.seek(0)
            err.seek(0)
            data = out.read()
            return proc.returncode, data if raw else data.decode("utf-8", "replace"), err.read(65536).decode("utf-8", "replace").strip()

    def simple(self, args, **opts):
        code, out, err = self.run(args, **opts)
        if code:
            return dict(_fail(FAILED), detail=err[:4000])
        return {"ok": True, "output": out.strip()}

    def query(self, action, p):
        if action == "status":
            result = self.simple(["status", "--porcelain=v2", "--branch", "--untracked-files=all", "-z"])
            if not result["ok"]:
                return result
            merging = self.run(["rev-parse", "-q", "--verify", "MERGE_HEAD"])[0] == 0
            stashes = self.run(["stash", "list", "--format=%gd"])[1]
            return dict(ok=True, **status(result["output"]), merging=merging, stashes=len(stashes.splitlines()))
        if action == "branches":
            result = self.simple(["for-each-ref", "--format=" + REF_FORMAT, "--sort=refname", "refs/heads", "refs/remotes"])
            if not result["ok"]:
                return result
            return dict(ok=True, **branches(result["output"]), remotes=remotes(self.run(["remote", "-v"])[1]))
        if action == "log":
            count = min(max(int(p.get("limit") or 50), 1), 500)
            offset = max(int(p.get("skip") or 0), 0)
            code, out, err = self.run(["log", "--format=" + LOG_FORMAT, "--date-order", "-n", str(count + 1), f"--skip={offset}", "HEAD", "--"])
            if code and not re.search("does not have any commits|bad default revision|bad revision 'HEAD'|unknown revision|ambiguous argument 'HEAD'", err, re.I):
                return dict(_fail(FAILED), detail=err[:4000])
            rows = log_rows(out)
            return dict(ok=True, commits=rows[:count], more=len(rows) > count)
        if action == "commitFiles":
            sha, parent = p.get("hash") or "", p.get("parent") or ""
            if not HASH.fullmatch(sha) or (parent and not HASH.fullmatch(parent)):
                return _fail(FAILED)
            args = ["diff", "--name-status", "-z", "-M", parent, sha, "--"] if parent else [
                "diff-tree", "--root", "-r", "-M", "--name-status", "-z", "--no-commit-id", sha, "--"]
            result = self.simple(args)
            return {"ok": True, "files": changed_files(result["output"])} if result["ok"] else result
        rev = p.get("rev") or ""
        clean = _paths([p.get("path")])[0]
        if rev not in ("HEAD", ":0") and not HASH.fullmatch(rev):
            return _fail(BAD_PATH)
        code, data, err = self.run(["show", rev + ":" + clean], raw=True)
        if code:
            if re.search("does not exist in|exists on disk, but not in|bad object|invalid object name|is in the index, but not at stage|Not a valid object name", err, re.I):
                return dict(ok=True, missing=True, content="")
            return dict(_fail(FAILED), detail=err[:4000])
        if b"\0" in data[:8000]:
            return _fail("Binary files cannot be opened in the editor.")
        return dict(ok=True, missing=False, content=data.decode("utf-8", "replace"))

    def change(self, action, p):
        if action in SIMPLE:
            return self.simple(SIMPLE[action])
        if action == "stage":
            return self.simple(["add", "-A", "--", *_paths(p.get("paths"))])
        if action == "unstage":
            paths = _paths(p["paths"]) if "paths" in p else ["."]
            result = self.simple(["restore", "--staged", "--", *paths])
            if not result["ok"] and re.search("HEAD|invalid reference|could not resolve", result["detail"], re.I):
                result = self.simple(["rm", "--cached", "-r", "-q", "--", *paths])
            return {"ok": True} if result["ok"] else result
        if action in ("discard", "discardAll"):
            tracked, untracked = ["."], ["."]
            if action == "discard":
                entries = p.get("entries")
                if not isinstance(entries, list) or not entries:
                    return _fail(BAD_PATH)
                paths = _paths([item.get("path") if isinstance(item, dict) else None for item in entries])
                tracked = [path for path, item in zip(paths, entries) if not item.get("untracked")]
                untracked = [path for path, item in zip(paths, entries) if item.get("untracked")]
            if tracked:
                result = self.simple(["restore", "--", *tracked])
                if not result["ok"] and not (action == "discardAll" and re.search("pathspec .* did not match", result["detail"])):
                    return result
            result = self.simple(["clean", "-f", "-d", "--", *untracked]) if untracked else {"ok": True}
            return {"ok": True} if result["ok"] else result
        if action == "commit":
            message = (p.get("message") or "").strip()
            amend = p.get("amend") is True
            if not (message or amend) or len(message) > 65536:
                return _fail("The commit message is empty.")
            args = ["commit"] + (["--amend"] if amend else []) + (["-F", "-"] if message else ["--no-edit"])
            result = self.simple(args, input=message + "\n")
            return dict(ok=True, hash=self.run(["rev-parse", "HEAD"])[1].strip()) if result["ok"] else result
        if action == "push":
            args = ["push"]
            if self.run(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"])[0]:
                names = self.run(["remote"])[1].splitlines()
                if not names:
                    return _fail("No remote is configured.")
                args.extend(["-u", "origin" if "origin" in names else names[0], "HEAD"])
            code, _, err = self.run(args)
            return dict(ok=True, output=err) if not code else dict(_fail(FAILED), detail=err[:4000])
        if action == "stash":
            message = (p.get("message") or "").strip()[:500]
            return self.simple(["stash", "push", "--include-untracked"] + (["-m", message] if message else []))
        name = p.get("branch" if action in ("checkout", "merge") else "name")
        if not isinstance(name, str) or not 0 < len(name) <= 250 or name.startswith("-") or self.run(["check-ref-format", "--branch", name])[0]:
            return _fail(BAD_BRANCH)
        if action == "merge":
            code, out, err = self.run(["merge", "--no-edit", name])
            if not code:
                return dict(ok=True, output=out.strip())
            if re.search("CONFLICT|Automatic merge failed", out + err, re.I):
                return dict(ok=True, conflicts=True, output=out.strip())
            return dict(_fail(FAILED), detail=err[:4000])
        if action == "checkout":
            args = ["checkout"] + (["--track"] if p.get("remote") else []) + [name, "--"]
        elif action == "createBranch":
            args = ["checkout", "-b", name, "--"] if p.get("checkout", True) else ["branch", name]
        else:
            args = ["branch", "-D" if p.get("force") is True else "-d", name]
        result = self.simple(args)
        return {"ok": True} if result["ok"] else result


QUERIES = ("status", "branches", "log", "commitFiles", "showFile")
ACTIONS = (*SIMPLE, "stage", "unstage", "discard", "discardAll", "commit", "push", "stash", "merge", "checkout", "createBranch", "deleteBranch")


def execute(action, root, payload=None, unavailable=False, env=None):
    if not root:
        return _fail(REPOSITORY)
    try:
        git = None if unavailable else executable()
        folder = Path(root) / "codebase"
        if folder.is_symlink():
            return _fail(REPOSITORY)
        exists = (folder / ".git").exists()
        if action == "repository":
            return dict(ok=True, git=True, repository=exists) if git else dict(ok=True, git=False, repository=False, errorKey=MISSING)
        if not git:
            return _fail(MISSING)
        repo = Repository(folder, git, env or {})
        if action == "init":
            folder.mkdir(parents=True, exist_ok=True)
            result = repo.simple(["-c", "init.defaultBranch=main", "init"])
            return {"ok": True} if result["ok"] else result
        if not exists:
            return _fail(REPOSITORY)
        if action in QUERIES:
            return repo.query(action, payload or {})
        if action in ACTIONS:
            return repo.change(action, payload or {})
        return _fail(FAILED)
    except ValueError as error:
        if str(error) in (BAD_PATH, "The file is too large to open in the editor."):
            if str(error) == BAD_PATH:
                return _fail(BAD_PATH)
            return dict(_fail(str(error)), detail="Output too large")
        return dict(_fail(FAILED), detail=str(error)[:4000])
    except subprocess.TimeoutExpired:
        return dict(_fail(FAILED), detail="Git took too long")
    except (OSError, TypeError, AttributeError, subprocess.SubprocessError) as error:
        return dict(_fail(FAILED), detail=str(error)[:4000])


METHODS = {"git." + name: handler for name, handler in {
    "execute": execute, "candidates": candidates, "executable": executable, "parseStatus": status, "parseLog": log_rows, "parseRefs": refs,
    "parseBranches": branches, "parseRemotes": remotes, "parseNameStatus": changed_files,
}.items()}
