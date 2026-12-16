"""Per-launch native v1 catalog, derived from the installed CLI's own catalog.

Only protocol selection changes. Provider, model metadata, supported effort,
instructions and capabilities stay untouched. No global config/cache mutation.
"""
from contextlib import contextmanager
import copy
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile

from engine.errors import EngineError


def select_native_v1(catalog, model=""):
    if not isinstance(catalog, dict) or not isinstance(catalog.get("models"), list) or not catalog["models"]:
        raise EngineError("Codex did not return a complete native model catalog.")
    result = copy.deepcopy(catalog)
    candidates = [item for item in result["models"] if isinstance(item, dict) and item.get("slug")
                  and (not model or item["slug"] == model)]
    if not candidates:
        raise EngineError("The selected Codex model is absent from its native catalog: " + model)
    changes = []
    for item in candidates:
        before = item.get("multi_agent_version")
        if before not in (None, "v1", "v2"):
            raise EngineError("Unsupported native multi-agent protocol for " + item["slug"] + ": " + str(before))
        item["multi_agent_version"] = "v1"
        changes.append({"model": item["slug"], "previousVersion": before, "version": "v1",
                        "catalogMultiAgentReasoningEffort": item.get("multi_agent_reasoning_effort")})
    return result, changes


@contextmanager
def native_catalog(binary, model, cwd, extra_env=None, *, enabled=True):
    """Keep the official override alive for the complete app-server lifetime."""
    if not enabled:
        yield [], None
        return
    from engine.chat_isolation import provider_runtime_env
    from engine.providers import cli_env
    env = cli_env()
    env.update(provider_runtime_env(extra_env))
    try:
        run = subprocess.run([binary, "debug", "models"], cwd=cwd, env=env, text=True,
                             stdin=subprocess.DEVNULL, capture_output=True, timeout=30)
    except (OSError, subprocess.TimeoutExpired) as error:
        raise EngineError("Could not obtain Codex's native model catalog: " + str(error)) from error
    if run.returncode:
        raise EngineError("Codex native model catalog failed: " + (run.stderr.strip() or str(run.returncode)))
    try:
        original = json.loads(run.stdout)
    except (ValueError, TypeError) as error:
        raise EngineError("Codex returned an unreadable native model catalog.") from error
    catalog, changes = select_native_v1(original, model)
    with tempfile.TemporaryDirectory(prefix="yaam-codex-catalog-", dir=env.get("TMPDIR")) as folder:
        path = Path(folder) / "models.json"
        encoded = (json.dumps(catalog, ensure_ascii=False) + "\n").encode()
        path.write_bytes(encoded)
        os.chmod(path, 0o600)
        diagnostic = {"source": "codex debug models", "protocol": "v1", "models": changes,
                      "catalogSha256": hashlib.sha256(encoded).hexdigest()}
        yield ["-c", "model_catalog_json=" + json.dumps(str(path)),
               "-c", "features.multi_agent=true", "-c", "features.multi_agent_v2=false"], diagnostic
