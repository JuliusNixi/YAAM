"""Replace one child's execution via a native creation by its existing parent.

The child checkpoint is a shadow generation until native creation, exact input,
terminal state and host persistence are confirmed. Its first answer is private
checkpoint evidence, never a task result. No provider process is launched here.
"""
import copy
import hashlib
import json
import os
import subprocess
import time
import uuid

from engine import native_child_generations as generations

TIMEOUT = 165


def _digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False).encode()).hexdigest()


def active_native_id(child, provider):
    if provider == "grok" and getattr(child, "grok_active_native_run", None):
        return child.grok_active_native_run
    if getattr(child, "native_active_id", None):
        return child.native_active_id
    identities = [child.id, *child.aliases]
    if provider == "claude":
        import re
        exact = [ident for ident in identities if re.fullmatch(r"a[0-9a-f]{8,64}", ident)]
    elif provider == "qwen":
        exact = [ident for ident in identities if "-call_" in ident or "-toolu_" in ident]
    else:
        exact = []
        for ident in identities:
            try:
                uuid.UUID(ident)
                exact.append(ident)
            except (ValueError, AttributeError):
                pass
    return exact[-1] if len(exact) == 1 else child.id


class NativeChildReplacement:
    def __init__(self, context):
        self.context = context
        self.owner = context.owner
        self.current = None
        process = self.owner.process
        runtime = getattr(process, "native_generation_runtime_id", None)
        if runtime is None:
            runtime = uuid.uuid4().hex
            process.native_generation_runtime_id = runtime
        self.runtime_id = runtime
        self.runtime_pid = getattr(getattr(process, "proc", None), "pid", None) or os.getpid()
        self.runtime_start = self._started_at(self.runtime_pid)
        self._reconcile_stopped_runtime()

    @property
    def scope(self):
        return self.owner.session.scope

    def _entry(self):
        if self.current is None:
            return None
        return generations.load(self.scope)["children"].get(self.current["child"].id)

    @staticmethod
    def _alive(pid):
        if not isinstance(pid, int) or pid <= 0:
            return False
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return False
        except PermissionError:
            return True
        return True

    @staticmethod
    def _started_at(pid):
        """Match the process-tree helper's OS start identity, never its argv."""
        if not isinstance(pid, int) or pid <= 0:
            return None
        try:
            result = subprocess.run(["ps", "-p", str(pid), "-o", "lstart="], capture_output=True,
                text=True, timeout=2, env={**os.environ, "LC_ALL": "C"})
        except (OSError, subprocess.SubprocessError):
            return None
        return result.stdout.strip() if result.returncode == 0 and result.stdout.strip() else None

    def _reconcile_stopped_runtime(self):
        """Retire uncertain executions only after their owning runtime died.

        This releases the *parent's* review tools, never old child context.
        An explicit new checkpoint is required before this logical child can
        receive more work. A still-live owner always keeps the barrier.
        """
        if not getattr(self.owner.session, "scope", None):
            return
        reconciled = []
        for identity, entry in generations.load(self.scope)["children"].items():
            tx = entry.get("transaction") or {}
            if entry["phase"] not in generations.PENDING or tx.get("runtimeId") == self.runtime_id:
                continue
            if type(tx.get("runtimePid")) is not int or tx["runtimePid"] <= 0:
                continue  # Legacy/incomplete ownership is not evidence of exit.
            if self._alive(tx.get("runtimePid")):
                observed_start = self._started_at(tx["runtimePid"])
                if not tx.get("runtimeStart") or not observed_start or tx["runtimeStart"] == observed_start:
                    continue  # Same owner, or insufficient OS evidence.
            def reconcile(value):
                if not value or value["phase"] not in generations.PENDING:
                    return value
                previous = value["transaction"]
                value["phase"] = generations.RECOVERY
                value["retiredIds"] = sorted({*value["retiredIds"], *value["activeIds"],
                    *previous["oldIds"], *previous["candidateIds"]})
                value["abandonedCheckpoint"] = {"token": previous["token"],
                    "runtimeId": previous.get("runtimeId"), "runtimePid": previous.get("runtimePid"),
                    "runtimeStart": previous.get("runtimeStart"),
                    "candidateIds": previous["candidateIds"], "reason": "owning runtime stopped"}
                value.pop("transaction", None)
                return value
            generations.update(self.scope, identity, reconcile)
            reconciled.append(identity)
        if reconciled and not any(entry["phase"] in generations.PENDING
                for entry in generations.load(self.scope)["children"].values()):
            for identity in reconciled:
                self.context._lock(identity, False)

    def restore_for_checkpoint(self, identity):
        """Restore the stable host record when an interrupted runtime is gone."""
        entry = generations.find(self.scope, identity)
        if not entry or entry["phase"] not in (generations.RECOVERY, generations.OFFLINE) or identity != entry["logicalId"]:
            return None
        from engine.subagent_store import folder, archived
        from engine.subagents import SubagentSession
        record = {"id": identity, "continuationId": entry["childChatId"]}
        if archived(self.scope, record):
            raise ValueError("Archived subagents cannot recover a native checkpoint.")
        target = folder(self.scope, record) / "native.json"
        if target.resolve() != target:
            raise ValueError("The logical child record cannot be a symlink.")
        saved = copy.deepcopy(getattr(self, "parent_reset_records", {}).get(identity)) or json.loads(target.read_text(encoding="utf-8"))
        if saved.get("id") != identity or saved.get("parentChatId") != self.scope["chat_id"]:
            raise ValueError("The logical child record does not match its checkpoint.")
        hub = self.owner.state["subagents"]
        child = SubagentSession(identity, saved.get("title", "Subagent"), saved.get("type", ""),
            saved.get("input", ""), hub=hub, title_source=saved.get("titleSource", "task"))
        child.transcript.chunks = [saved.get("output", "")]
        child.transcript.answers = [saved.get("answerText", "")]
        child.messages = copy.deepcopy(saved.get("messages", child.messages))
        child.status = saved.get("nativeStatus", "waiting") if identity in getattr(self, "parent_reset_records", {}) else "waiting"
        child.completed_at = saved.get("completedAt")
        child.resolution = copy.deepcopy(saved.get("resolution"))
        child.task_summary, child.result_summary = saved.get("taskSummary", ""), saved.get("resultSummary", "")
        child.creation_snapshot = generations.snapshot_for_alias(self.scope, identity)
        child.creation_scope = copy.deepcopy(child.creation_snapshot["scope"])
        child.aliases = list(dict.fromkeys([*saved.get("aliases", []), *entry["activeIds"], *entry["retiredIds"]]))
        child.native_active_id, child.native_generation = entry["activeNativeId"], entry["generation"]
        child.retired_native_ids = list(entry["retiredIds"])
        child.context_replacement_pending = True
        for alias in [identity, *child.aliases]:
            hub.sessions[alias] = child
        return child

    def start(self, item):
        from engine.subagent_scope import find_native_snapshot
        from engine.chat_scope import build_chat_scope
        from engine.conversation_isolation_mcp import prompt_with_chat_scope
        from engine.providers import _with_ask_hint
        owner, context = self.owner, self.context
        # AGY binds controls before entering JSONLineProcess. By the time a
        # checkpoint is requested its actual native PID must be captured;
        # the host's exit alone cannot prove an orphan CLI has terminated.
        native_pid = getattr(getattr(owner.process, "proc", None), "pid", None)
        if native_pid and native_pid != self.runtime_pid:
            self.runtime_pid = native_pid
            self.runtime_start = self._started_at(native_pid)
        if self.current and self.current.get("phase") not in ("failed",):
            raise ValueError("A native child replacement is already pending.")
        if not getattr(owner.session, "completed", False):
            raise ValueError("Wait for the current parent response before replacing a child context.")
        if not callable(getattr(owner.session, "queue_context_followup", None)):
            raise ValueError("This live session cannot queue a transactional native child replacement.")
        try:
            child = owner._child(str(item["agentId"]))
        except ValueError:
            child = self.restore_for_checkpoint(str(item["agentId"]))
            if child is None:
                raise
        recovering = (self.current and self.current.get("phase") == "failed"
                      and self.current["child"] is child)
        parent_reset = item.get("parentResetToken") and getattr(context, "agy_parent", None)
        if parent_reset and item["parentResetToken"] != context.agy_parent["proposal"]["token"]:
            raise ValueError("The parent context restoration token changed.")
        if context.targets and not parent_reset and (not recovering or context.targets != {child.id}):
            raise ValueError("Another native context checkpoint is pending; finish its transaction first.")
        if child.status == "running":
            raise ValueError("Wait for this native child to stop before replacing its context.")
        prior_generation = generations.find(self.scope, child.id)
        if (owner.provider == "antigravity" and not getattr(child, "native_terminal_confirmed", False)
                and (not prior_generation or prior_generation["phase"] not in (generations.RECOVERY, generations.OFFLINE))):
            raise ValueError("Wait for Antigravity's native child stop receipt before replacing its context.")
        if self.current and self.current.get("candidate") and self.current["candidate"].status == "running":
            raise ValueError("The previous native checkpoint has not stopped; replacement remains blocked.")
        if recovering and (self._entry().get("transaction") or {}).get("authorizedCallId"):
            previous_candidate = self.current.get("candidate")
            if (previous_candidate is None or self.owner.provider != "antigravity"
                    and active_native_id(previous_candidate, self.owner.provider) == previous_candidate.assignment_spawn_id
                    or self.owner.provider == "antigravity" and not getattr(previous_candidate, "native_terminal_confirmed", False)):
                raise ValueError("The authorized native checkpoint has no confirmed terminal identity; stop its parent runtime before recovery.")
        snapshot = find_native_snapshot(self.scope, child.id)
        if snapshot is None or snapshot.get("agentId") != child.id:
            raise ValueError("The child's stable creation snapshot is unavailable.")
        if snapshot.get("provider") != owner.provider:
            raise ValueError("Native replacement requires the child's original provider.")
        kind = child.type or ("general-purpose" if owner.provider != "antigravity" else "")
        if not kind or kind.lower() in ("fork", "self", "research", "explore", "plan"):
            raise ValueError("This child type does not expose a verified fresh, resumable and isolated native generation.")
        token = str(item.get("controlId") or uuid.uuid4().hex)
        # A unique native description correlates lifecycle messages even where
        # a provider omits the initiating call ID from child metadata.
        nonce = uuid.uuid4().hex
        agy_definition = None
        if owner.provider == "antigravity":
            origin = getattr(owner.process, "origins", {}).get(active_native_id(child, owner.provider), {})
            agy_definition = origin.get("definition") or generations.load(self.scope).get("definitions", {}).get(kind)
        agy_blocks = None
        if "Name" in (agy_definition or {}):
            from engine.agy_checkpoint_blocks import split
            from engine.agy_subagent_schema import scoped_checkpoint
            full_prompt = scoped_checkpoint(item["context"], snapshot, self.scope["root"])
            agy_blocks = split(full_prompt, nonce)
            if len(agy_blocks) > 1 and getattr(owner.process, "transport", None) != "tui":
                raise ValueError("A long Antigravity checkpoint requires the TUI transport's native transcript receipts.")
            prompt = agy_blocks[0]
        else:
            scoped = prompt_with_chat_scope(item["context"], build_chat_scope({"conversationId": snapshot["childChatId"]}, self.scope["root"]))
            prompt = _with_ask_hint(scoped, preview=True, model=snapshot.get("model", ""), effort=snapshot.get("effort", ""))
        tool, arguments = generations.expected_call(owner.provider, kind, prompt, nonce, agy_definition=agy_definition)
        parent = owner.state.get("provider_identity") or {}
        selection = {key: snapshot[key] for key in ("model", "effort")
                     if snapshot.get(key) and snapshot[key] != parent.get(key)}
        if owner.provider == "antigravity":
            if "effort" in selection:
                raise ValueError("Antigravity cannot restore a different child effort with its native invocation.")
            if "model" in selection:
                arguments.get("Subagents", [arguments])[0]["Model"] = selection["model"]
        else:
            arguments.update(selection)
        if owner.provider == "antigravity":
            home = (getattr(owner.process, "extra_env", None) or {}).get("HOME")
            parent_id = owner.state.get("session_id")
            if home and parent_id:
                from pathlib import Path
                from engine.antigravity_agent_hooks import validate_invocation
                # Private AGY definitions disappear with their CLI profile.
                # Refuse before locking so the native parent can recreate its
                # original definition, then retry this explicit checkpoint.
                validate_invocation({"toolCall": {"name": tool, "args": arguments},
                    "artifactDirectoryPath": str(Path(home) / ".gemini/antigravity-cli/brain" / parent_id),
                    "workspacePaths": [str(owner.process.cwd)]}, home, self.scope)
        old_ids = sorted({child.id, *child.aliases, active_native_id(child, owner.provider)})
        def begin(previous):
            if previous and previous["phase"] == "prepared":
                raise ValueError("The prepared checkpoint requires commit or abort before another replacement.")
            if previous and previous["phase"] == "pending" and not self.current:
                raise ValueError("A previous native replacement was not reconciled; stop or recover its checkpoint first.")
            retired = set((previous or {}).get("retiredIds", []))
            retired.update(((previous or {}).get("transaction") or {}).get("candidateIds", []))
            return {"logicalId": child.id, "childChatId": snapshot["childChatId"], "provider": owner.provider,
                "phase": "pending", "generation": (previous or {}).get("generation", 0),
                "activeNativeId": active_native_id(child, owner.provider), "activeIds": old_ids,
                "retiredIds": sorted(retired),
                **({"offlineCheckpoint": previous["offlineCheckpoint"]} if previous and previous.get("offlineCheckpoint") else {}),
                "transaction": {
                    "token": token, "nonce": nonce, "tool": tool, "arguments": arguments,
                    "prompt": prompt, "snapshotHash": _digest(snapshot), "oldIds": old_ids,
                    "candidateIds": [], "createdAt": time.time(), "runtimeId": self.runtime_id,
                    "runtimePid": self.runtime_pid, "runtimeStart": self.runtime_start}}
        entry = generations.update(self.scope, child.id, begin)
        item = {**item, "threadId": child.id, "started": time.monotonic(), "childReplacement": True,
                "changed": False, "context": prompt, "checkpointCharacters": len(item["context"]), "holdUntilCommit": True}
        self.current = {"item": item, "child": child, "snapshot": copy.deepcopy(snapshot),
                        "entry": entry, "phase": "pending", "candidate": None}
        if agy_blocks and len(agy_blocks) > 1:
            self.current["agyBlocks"] = agy_blocks
            item["context"] = full_prompt
        owner.state["subagents"].child_replacement = self
        context.failed.pop(child.id, None)
        context.targets.add(child.id)
        context._lock(child.id, True)
        child.context_replacement_pending = True
        notice = {"requestId": owner.session.request_id, "payload": owner.session.payload, "scope": owner.session.scope,
            "automatic": True, "message": "[YAAM native child context replacement]\n" + json.dumps({
                "transaction": token, "nativeCreation": {"tool": tool, "arguments": arguments}}, ensure_ascii=False) +
            "\nCall exactly this native creation tool once with these exact arguments. The host is replacing only "
            "the idle child's execution. Do not resume a previous child, fork parent history, change model or effort, "
            "run other tools, or treat the checkpoint as a task. After the tool receipt, end this control turn. "
            "YAAM validates native identity and terminal state and performs the commit; a model acknowledgement is not evidence."}
        try:
            if parent_reset:
                from engine.agy_parent_context import _maintenance
                _maintenance(context, tool, arguments)
            else:
                owner.session.queue_context_followup(notice, token)
        except Exception:
            self.fail("The parent could not queue the native creation control.")

    def _candidate(self, ident, title, kind, prompt):
        from engine.subagents import SubagentSession
        state = self.current
        if state is None or state["phase"] not in ("pending", "failed"):
            return None
        tx = self._entry()["transaction"]
        if title != "YAAM checkpoint " + tx["nonce"] or prompt not in ("", tx["prompt"]):
            return None
        candidate = state.get("candidate")
        if candidate is None:
            candidate = SubagentSession(ident, title, kind, tx["prompt"], hub=self.owner.state["subagents"], title_source="task")
            candidate.replacement_token = tx["token"]
            candidate.creation_snapshot = copy.deepcopy(state["snapshot"])
            candidate.creation_scope = copy.deepcopy(getattr(state["child"], "creation_scope", self.scope))
            candidate.spawned = True
            candidate.assignment_spawn_id = ident
            state["candidate"] = candidate
        self.owner.state["subagents"].sessions[ident] = candidate
        self.observe_identity(candidate, ident)
        return candidate

    def spawn(self, ident, name, source):
        if self.current is None or self.current["phase"] not in ("pending", "failed"):
            return None
        tx = self._entry()["transaction"]
        if not generations.same_creation(str(name), source, tx):
            return None
        candidate = self._candidate(ident, "YAAM checkpoint " + tx["nonce"], self.current["child"].type, tx["prompt"])
        if candidate:
            self.current["observedCallId"] = ident
        return candidate

    def ensure(self, ident, title, kind, prompt):
        return self._candidate(ident, title, kind, prompt)

    def observe_identity(self, candidate, ident):
        state = self.current
        if not state or candidate is not state.get("candidate"):
            return
        if ident != candidate.id and ident not in candidate.aliases:
            candidate.aliases.append(ident)
        def bind(entry):
            if entry["transaction"]["token"] != state["item"]["controlId"]:
                raise ValueError("The native checkpoint identity changed.")
            if ident in entry["transaction"]["oldIds"] or ident in entry["retiredIds"]:
                raise ValueError("Native replacement reused an existing or retired generation.")
            entry["transaction"]["candidateIds"] = sorted({*entry["transaction"]["candidateIds"], ident})
            return entry
        generations.update(self.scope, state["child"].id, bind)

    def is_shadow(self, child):
        return bool(getattr(child, "replacement_token", None))

    def observe_active(self, child):
        """Grok native resume creates another run inside the active generation."""
        if self.current or not getattr(child, "native_generation", 0):
            return
        native_id = active_native_id(child, self.owner.provider)
        if native_id == getattr(child, "native_active_id", None):
            return
        if native_id in getattr(child, "retired_native_ids", ()):
            raise ValueError("A retired native generation cannot become active.")
        def resumed(entry):
            if not entry or entry["phase"] != "active":
                raise ValueError("The native generation requires recovery.")
            entry["activeNativeId"] = native_id
            entry["activeIds"] = sorted({*entry["activeIds"], native_id})
            return entry
        generations.update(self.scope, child.id, resumed)
        child.native_active_id = native_id

    def pump(self):
        state = self.current
        if not state or state["phase"] != "pending":
            return
        candidate = state.get("candidate")
        terminal_confirmed = self.owner.provider != "antigravity" or bool(getattr(candidate, "native_terminal_confirmed", False))
        if candidate is not None and candidate.status == "failed" and terminal_confirmed:
            self.fail("The replacement native checkpoint failed.")
            return
        if (candidate is not None and candidate.status in ("completed", "waiting") and terminal_confirmed
                and getattr(self.owner.session, "completed", False)):
            entry = self._entry()
            tx = entry["transaction"]
            native_id = active_native_id(candidate, self.owner.provider)
            authorized = tx.get("authorizedCallId")
            # Qwen hooks generate their own toolu_* identity, distinct from
            # ACP's call_* ID. Both are recorded; the nonce, exact input and
            # single permitted creation correlate their native lifecycle.
            if (not authorized or self.owner.provider in ("claude", "grok") and authorized != state.get("observedCallId")
                    or native_id == candidate.assignment_spawn_id and self.owner.provider != "antigravity"
                    or native_id not in tx["candidateIds"] or native_id in tx["oldIds"]):
                # Lifecycle may precede the final native tool receipt which
                # carries the real child identity. Wait within the deadline.
                pass
            else:
                from engine.subagent_scope import load_subagent_scope
                if state.get("agyBlocks"):
                    from engine.agy_checkpoint_blocks import advance
                    try:
                        if time.monotonic() - state["item"]["started"] > TIMEOUT:
                            raise ValueError("Antigravity checkpoint block delivery timed out.")
                        if not advance(self, entry, native_id):
                            return
                    except (ValueError, OSError, EOFError) as error:
                        self.fail(str(error))
                        return
                snapshot = load_subagent_scope(self.scope["root"], entry["childChatId"])
                if _digest(snapshot) != tx["snapshotHash"]:
                    self.fail("The child creation snapshot changed during native replacement.")
                    return
                def prepare(value):
                    value["phase"] = "prepared"
                    value["transaction"]["newNativeId"] = native_id
                    return value
                generations.update(self.scope, state["child"].id, prepare)
                state["phase"] = "prepared"
                state["item"]["changed"] = True
                self.owner.session.drop_context_followups(state["item"]["controlId"])
                self.context._reply(state["item"], ok=True, accepted=True, native=True, contextReplaced=True,
                    nativeGenerationReplaced=True, threadId=native_id, previousThreadId=entry["activeNativeId"],
                    logicalAgentId=state["child"].id)
                return
        if time.monotonic() - state["item"]["started"] > TIMEOUT:
            self.fail("The provider did not confirm a fresh native child checkpoint before the deadline.")

    def fail(self, detail, control_id=None):
        state = self.current
        if not state:
            return
        def failed(entry):
            if entry:
                entry["phase"] = "failed"
            return entry
        generations.update(self.scope, state["child"].id, failed)
        state["phase"] = "failed"
        state["item"]["changed"] = True  # A dispatched native creation may still finish.
        self.owner.session.drop_context_followups(state["item"]["controlId"])
        reply = {**state["item"], **({"controlId": control_id} if control_id else {})}
        self.context._reply(reply, ok=False, contextChanged=True, recoveryRequired=True,
                            detail=detail)

    def commit(self, item):
        from engine.chat_access import _locked
        entry = self._entry()
        if entry is None:
            raise ValueError("Unknown native child replacement checkpoint.")
        # Direct child grants use this same lock. Their snapshot cannot change
        # between the final hash check and activation of the new generation.
        with _locked(self.scope["root"], entry["childChatId"]):
            child = self._commit_locked(item)
        # Publishing may persist the existing creation snapshot through the
        # same child lock (notably after restart); never invoke that callback
        # while the non-reentrant file lock is still held.
        self.owner.state["subagents"].emit(session=child, force=True)

    def _commit_locked(self, item):
        state = self.current
        if not state or state["phase"] != "prepared" or item.get("contextToken") != state["item"]["controlId"]:
            raise ValueError("Unknown native child replacement checkpoint.")
        from engine.subagent_scope import load_subagent_scope
        from engine.subagent_store import atomic_json, folder, save_native
        entry = self._entry()
        tx = entry["transaction"]
        if _digest(load_subagent_scope(self.scope["root"], entry["childChatId"])) != tx["snapshotHash"]:
            raise ValueError("The original child snapshot changed before checkpoint commit.")
        old, candidate = state["child"], state["candidate"]
        if candidate is None or candidate.status not in ("completed", "waiting"):
            raise ValueError("The new native checkpoint is not terminal.")
        audit = {"checkpoint": True, "generation": entry["generation"] + 1, "nativeId": tx["newNativeId"],
            "previousNativeId": entry["activeNativeId"], "input": tx["prompt"], "output": candidate.transcript.text(),
            "token": tx["token"], "authorizedCallId": tx["authorizedCallId"],
            "observedCallId": state.get("observedCallId"), "authorizationMode": tx.get("authorizationMode")}
        if state.get("agyBlocks"):
            from engine.agy_checkpoint_blocks import confirmed
            process = self.owner.process
            native = tx["newNativeId"]
            if confirmed(process, native, state["agyBlocks"]) != len(state["agyBlocks"]):
                raise ValueError("The full native child checkpoint changed before commit.")
            stop = process.latest[native]
            audit["input"] = state["item"]["context"]
            data = audit["input"].encode()
            audit["antigravityImport"] = {"parentId": process.native_id, "blocks": len(state["agyBlocks"]),
                "inputBytes": len(data), "inputSha256": hashlib.sha256(data).hexdigest(),
                "idleSequence": stop["sequence"], "transcriptSha256": stop["transcriptSha256"]}
        audit_name = "native-checkpoint-" + hashlib.sha256(tx["token"].encode()).hexdigest() + ".json"
        atomic_json(folder(self.scope, old.snapshot()) / audit_name, audit)
        next_generation = entry["generation"] + 1
        retired_ids = sorted({*entry["retiredIds"], *tx["oldIds"]})
        aliases = list(dict.fromkeys([*old.aliases, *tx["candidateIds"]]))
        staged = {**old.snapshot(), "nativeActiveId": tx["newNativeId"], "nativeGeneration": next_generation,
            "retiredNativeIds": retired_ids, "aliases": aliases, "context": dict(candidate.context)}
        staged["contextUpdating"] = False
        # The journal remains prepared while record/index writes happen. A
        # crash or disk error cannot release either execution's tools. Do not
        # mutate the in-memory task until its durable authority is committed.
        save_native(self.scope, staged, old)
        def activate(value):
            if not value or value["phase"] != "prepared" or value["transaction"]["token"] != tx["token"]:
                raise ValueError("The native generation changed before host commit.")
            value.update(phase="active", generation=next_generation, activeNativeId=tx["newNativeId"],
                activeIds=list(tx["candidateIds"]), retiredIds=retired_ids)
            value["lastCheckpoint"] = {"token": tx["token"], "nativeId": tx["newNativeId"]}
            if self.owner.provider == "claude":
                value["lastCheckpoint"]["contextCharacters"] = state["item"]["checkpointCharacters"]
            if value.get("offlineCheckpoint"):
                value["lastCheckpoint"]["offlineToken"] = value.pop("offlineCheckpoint")["token"]
            value.pop("transaction", None)
            return value
        if hasattr(self, "batch_activations"):
            self.batch_activations.append((old.id, activate))
        else:
            generations.update(self.scope, old.id, activate)
        # Keep the logical record, full task history, status and resolution.
        # The candidate's initial answer is checkpoint evidence only.
        old.native_active_id = tx["newNativeId"]
        old.native_terminated = False
        old.native_generation = next_generation
        old.retired_native_ids = retired_ids
        old.retired_spawn_ids.update(tx["oldIds"])
        old.aliases = aliases
        old.context_replacement_pending = False
        old.native_terminal_confirmed = True
        old.event_state = candidate.event_state
        old.context = dict(candidate.context)
        old.context_tracker = candidate.context_tracker
        if old.context_tracker is not None:
            def changed(snapshot):
                old.context = snapshot
                old.hub.emit(session=old, force=True)
            old.context_tracker.on_snapshot = changed
        old.assignment_spawn_id = candidate.assignment_spawn_id
        if self.owner.provider == "grok":
            old.grok_active_native_run = tx["newNativeId"]
            old.grok_native_runs = set(getattr(old, "grok_native_runs", set())) | {tx["newNativeId"]}
        hub = self.owner.state["subagents"]
        for identity, session in list(hub.sessions.items()):
            if session is candidate:
                hub.sessions[identity] = old
        hub._pending.discard(candidate)
        self.owner.session.drop_context_followups(tx["token"])
        self.current = None
        return old

    def retired_event(self, event):
        # Only native envelope fields identify a caller. Model-authored text
        # and arbitrary tool arguments never identify a generation here.
        if not isinstance(event, dict) or not getattr(self.owner.session, "scope", None):
            return False
        data = event.get("data") or {}
        data = data if isinstance(data, dict) else {}
        params = event.get("params") or {}
        params = params if isinstance(params, dict) else {}
        update = params.get("update") or {}
        update = update if isinstance(update, dict) else {}
        body = event.get("step_update") or event.get("result") or {}
        body = body if isinstance(body, dict) else {}
        ids = {value for value in (event.get("parent_tool_use_id"), data.get("task_id"),
            event.get("task_id"), update.get("subagent_id"), update.get("child_session_id"),
            params.get("sessionId"), body.get("conversation_id")) if isinstance(value, str) and value}
        if not ids or not getattr(self.owner.session, "scope", None):
            return False
        retired = {ident for entry in generations.load(self.scope)["children"].values() for ident in entry["retiredIds"]}
        return bool(ids & retired)
