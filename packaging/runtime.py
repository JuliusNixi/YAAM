"""Assemble a relocatable CPython runtime for the native host."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile

HERE = Path(__file__).resolve().parent
RELEASE = "20261215"
PYTHON = "3.12.16"
# python-build-standalone install_only_stripped assets, verified before extraction.
DISTRIBUTIONS = {
    "darwin-arm64": ("aarch64-apple-darwin", "608715a9847420a9928bdf8d2fb8138b85fdd688880a5f957c25513160597255"),
    "darwin-x64": ("x86_64-apple-darwin", "c6383b7e07bfda82bde259e716b1a66b57e794601bc883c4a60a14d5685fa995"),
    "win32-x64": ("x86_64-pc-windows-msvc", "51ce1061f62891598a63d3adefd55d4e6381ac82f2d2dbc7fe352511789831da"),
    "linux-x64": ("x86_64-unknown-linux-gnu", "482ab7e324d42b0701f9ae88a8a86e9591b84a9a89d69e91d760796474609aad"),
    "linux-arm64": ("aarch64-unknown-linux-gnu", "377068f63325422b75679c9c1b3f9a73d5630ea545b289cfe4bc6b969dfd1c20"),
}


def download(url, output, expected):
    subprocess.run(["curl.exe" if sys.platform == "win32" else "curl", "--fail", "--location",
                    "--silent", "--show-error", "--retry", "4", "--proto", "=https",
                    "--output", str(output), url], check=True, timeout=600)
    with output.open("rb") as src:
        actual = hashlib.file_digest(src, "sha256").hexdigest()
    if expected != actual:
        raise ValueError(f"Incorrect SHA-256 for {url}: {actual}")


def install(resources, target):
    platform, digest = DISTRIBUTIONS[target]
    if not target.startswith(sys.platform + "-") or sys.version_info < (3, 12):
        raise RuntimeError("Run on the target OS using Python 3.12 or later.")
    prefix = resources / "python"
    if prefix.exists():
        raise FileExistsError(prefix)
    url = (f"https://github.com/astral-sh/python-build-standalone/releases/download/{RELEASE}/"
           f"cpython-{PYTHON}%2B{RELEASE}-{platform}-install_only_stripped.tar.gz")
    with tempfile.TemporaryDirectory() as scratch:
        archive = Path(scratch) / "python.tar.gz"
        download(url, archive, digest)
        with tarfile.open(archive, "r:gz") as data:
            if any(part.name.split("/")[0] != "python" for part in data):
                raise ValueError("Unexpected root in CPython archive.")
            data.extractall(scratch, filter="data")
        shutil.move(str(Path(scratch) / "python"), str(prefix))

    windows = sys.platform == "win32"
    python = prefix / ("python.exe" if windows else "bin/python3")
    lock = HERE / ("linux.lock" if target.startswith("linux") else target + ".lock")
    pip = [str(python), "-I", "-B", "-m", "pip", "--isolated", "--disable-pip-version-check"]
    build_env = os.environ.copy()
    if target == "darwin-x64":
        # Recent cryptography releases publish macOS wheels only for arm64.
        # Link OpenSSL statically so the installed app does not require Homebrew.
        openssl = build_env.get("OPENSSL_DIR") or subprocess.check_output(
            ["brew", "--prefix", "openssl@3"], text=True).strip()
        for name in ("libssl.a", "libcrypto.a"):
            if not (Path(openssl) / "lib" / name).is_file():
                raise RuntimeError(f"Static OpenSSL library missing: {name}")
        build_env.update(OPENSSL_DIR=openssl, OPENSSL_STATIC="1", MACOSX_DEPLOYMENT_TARGET="15.0")
    subprocess.run(pip + ["install", "--require-hashes", "--no-compile", "--no-warn-script-location",
                          "--retries", "5", "--timeout", "90", "--progress-bar", "off", "-r", str(lock)],
                   env=build_env, check=True)
    subprocess.run(pip + ["check"], check=True)
    inventory = json.loads(subprocess.check_output(pip + ["list", "--format=json"]))
    inventory = [entry for entry in inventory if entry["name"].lower() != "pip"]
    for entry in inventory:
        entry["source"] = f"https://pypi.org/project/{entry['name']}/{entry['version']}/"
    (resources / "python-components.json").write_text(json.dumps({
        "distribution": url, "sha256": digest, "packages": inventory,
    }, indent=2) + "\n", encoding="utf-8")

    # Drop launchers with build-host shebangs and installation tools. Keep
    # native libraries, package data, licenses, metadata and the bundled Pandoc.
    library = prefix / ("Lib" if windows else "lib/python3.12")
    packages = library / "site-packages"
    for folder in [prefix / "include", library / "test", library / "ensurepip",
                   packages / "pip", *packages.glob("pip-*.dist-info")]:
        if folder.is_dir():
            shutil.rmtree(folder)
    if windows:
        shutil.rmtree(prefix / "Scripts", ignore_errors=True)
    else:
        for entry in (prefix / "bin").iterdir():
            if entry.name not in ("python", "python3", "python3.12"):
                if entry.is_file() or entry.is_symlink():
                    entry.unlink()
    for cache in list(prefix.rglob("__pycache__")):
        if cache.is_dir():
            shutil.rmtree(cache)
    # No writes to application resources at startup, even from MCP children.
    (packages / "00-yaam-runtime.pth").write_text("import sys; sys.dont_write_bytecode = True\n", encoding="ascii")
    subprocess.run([str(python), "-I", "-B", "-c",
                    "import sys, pathlib; assert pathlib.Path(sys.prefix).resolve() == pathlib.Path(sys.argv[1]).resolve(); "
                    "assert sys.dont_write_bytecode; print(sys.version)", str(prefix)], check=True)


if __name__ == "__main__":
    install(Path(sys.argv[1]).resolve(), sys.argv[2])
