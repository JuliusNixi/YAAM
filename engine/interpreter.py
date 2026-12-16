import copy
import os
import re
import threading
import time

from engine.context import context_window_for_model
from engine.errors import EngineError
from engine.loader import find_node
from engine.outputs import (
    load_outputs,
    resolve_shell_index,
    resolve_text_index,
    resolve_evaluate_index,
    resolve_number_index,
    resolve_compute_index,
    resolve_boolean_index,
    resolve_color_index,
    result_output,
    save_node_output,
    save_open_output,
    save_shell_output,
    save_text_output,
    save_evaluate_output,
    save_number_output,
    save_compute_output,
    save_boolean_output,
    save_color_output,
    resolve_open_index,
)
from engine.refs import (compute_config, format_ref_error, node_has_output_refs, print_config,
                         require_ready_references, validate_output_refs)
from engine.schema import validate_workflow
from engine.registry import get_executor, load_default_executors
from engine.runtime import (
    finish_workflow,
    is_cancelled,
    is_halted,
    request_cancel,
    request_halt,
    reset as reset_runtime,
)
from engine.runs import read_state, write_state
from engine.schedule import PAST_START_AT, format_start_at, is_past, parse_start_at, wait_until
from engine.walk import START, STOP, executable_nodes, incoming_count, outgoing_map

DEFAULT_RUN_COLOR = "#ef4444"
_RUN_COLOR = re.compile(r"^#[0-9A-Fa-f]{6}$")
_RUN_ID = re.compile(r"[A-Za-z0-9]{1,50}")


def execute_node(project, name, on_context=None, on_role=None):
    load_default_executors()
    node = copy.deepcopy(find_node(project["workflow"], name))
    node_type = node.get("type") or "llm"
    run_id = project.get("run_id")
    workflow_run = isinstance(run_id, str) and bool(_RUN_ID.fullmatch(run_id))
    if node_type in ("print", "number", "compute", "boolean", "color", "if"):
        if not workflow_run:
            raise EngineError({"print": "Print can only run as part of a workflow.",
                               "number": "Number can only run as part of a workflow.",
                               "boolean": "Boolean can only run as part of a workflow.",
                               "color": "Color can only run as part of a workflow.",
                               "compute": "Compute can only run as part of a workflow.",
                               "if": "If can only run as part of a workflow."}[node_type])
    if node_type == "llm" and not workflow_run and node_has_output_refs(node):
        raise EngineError(
            "Test Execution cannot use output references. Use only static values, or run the complete workflow."
        )
    if node_type == "boolean":
        resolve_boolean_index(node, project.get("workflow"))
    if node_type == "color":
        resolve_color_index(node, project.get("workflow"))
    if node_type == "compute":
        resolve_compute_index(node, project.get("workflow"))
        config = compute_config(project["workflow"], node, node.get("name"))
        if not config["ok"]:
            raise EngineError(format_ref_error(config["errors"][0]))
        node.update(config["config"])
    if node_type == "print":
        config = print_config(project["workflow"], node.get("source"), node.get("asyncPrint", "false"), node.get("name"))
        if not config["ok"]:
            raise EngineError(format_ref_error(config["errors"][0]))
        node["source"] = config["source"]
        node["asyncPrint"] = config["asyncPrint"]
    if node_type in ("parallel", "merge"):
        return {"code": 0, "stdout": "", "stderr": ""}
    if is_halted():
        return {"code": 0, "stdout": "", "stderr": "", "halted": True}
    executor = get_executor(node_type)
    if executor is None:
        raise EngineError("Node type '{node_type}' is not executable yet.".format(node_type=node_type))
    run_id = project.get("run_id")
    lock = project.get("_lock")
    if lock is None:
        lock = threading.Lock()
    with lock:
        outputs = {}
        if isinstance(run_id, str) and run_id:
            outputs = load_outputs(project["root"], run_id)
        require_ready_references(project["workflow"], node, outputs, project.get("_completed_outputs"))
        executor.bind_inputs(node, project, outputs)
        appearance = copy.deepcopy(node.get("_role_appearance")) if node_type == "llm" else None
        if appearance is not None:
            appearance["roleResolvedAt"] = time.time_ns() / 1_000_000
    if appearance is not None and on_role is not None:
        on_role(copy.deepcopy(appearance))
    result = executor.execute(node, project, on_context=on_context)
    if appearance is not None and isinstance(result, dict):
        result["roleAppearance"] = appearance
    if is_halted():
        return {"code": 0, "stdout": "", "stderr": "", "halted": True}
    if isinstance(run_id, str) and run_id and isinstance(name, str):
        with lock:
            if node_type == "shell":
                save_shell_output(
                    project["root"],
                    run_id,
                    resolve_shell_index(node, project.get("workflow")),
                    result,
                )
            elif node_type == "text":
                save_text_output(
                    project["root"],
                    run_id,
                    resolve_text_index(node, project.get("workflow")),
                    result,
                )
            elif node_type == "evaluate":
                save_evaluate_output(
                    project["root"],
                    run_id,
                    resolve_evaluate_index(node, project.get("workflow")),
                    result,
                )
            elif node_type == "number":
                save_number_output(
                    project["root"],
                    run_id,
                    resolve_number_index(node, project.get("workflow")),
                    result,
                )
            elif node_type == "boolean":
                save_boolean_output(
                    project["root"], run_id,
                    resolve_boolean_index(node, project.get("workflow")), result,
                )
            elif node_type == "color":
                save_color_output(
                    project["root"], run_id,
                    resolve_color_index(node, project.get("workflow")), result,
                )
            elif node_type == "compute":
                save_compute_output(
                    project["root"], run_id,
                    resolve_compute_index(node, project.get("workflow")), result,
                )
            elif node_type == "open":
                save_open_output(
                    project["root"],
                    run_id,
                    resolve_open_index(node, project.get("workflow")),
                    result,
                )
            elif node_type not in ("parallel", "merge", "print", "if"):
                save_node_output(
                    project["root"], run_id, name, result_output(node, result)
                )
                if node_type == "llm":
                    from engine.outputs import save_llm_transcript
                    save_llm_transcript(
                        project["root"], run_id, name,
                        result.get("stdout") if isinstance(result.get("stdout"), str) else "",
                    )
            if (result.get("code") in (0, None)
                    and isinstance(project.get("_completed_outputs"), set)):
                project["_completed_outputs"].add(name)
    return result


def _run_discarded(root, run_id):
    """True once a waiting run was stopped from the designer or its record vanished."""
    state = read_state(root, run_id)
    return state is None or state.get("status") == "stopped"


def execute_workflow(project, run_id, color=None, start_at=None):
    root = project["root"]
    if not (isinstance(color, str) and _RUN_COLOR.match(color)):
        color = DEFAULT_RUN_COLOR
    agents = {}
    workflow = project.get("workflow") or {}
    try:
        scheduled_for = parse_start_at(start_at)
        if scheduled_for is not None and is_past(scheduled_for):
            raise EngineError(PAST_START_AT)
        schema_errors = validate_workflow(workflow, refs=False)
        if schema_errors:
            raise EngineError(format_ref_error(schema_errors[0]))
        executable_nodes(workflow)
        ref_errors = validate_output_refs(workflow)
        if ref_errors:
            raise EngineError(format_ref_error(ref_errors[0]))
    except EngineError as error:
        write_state(
            root,
            run_id,
            status="error",
            node=None,
            pid=os.getpid(),
            error=str(error),
            color=color,
            agents=agents,
        )
        raise
    if scheduled_for is not None:
        # The workflow was read and validated above; the process now idles on the
        # system clock and starts the ordinary execution when the time arrives.
        write_state(
            root,
            run_id,
            status="scheduled",
            node=None,
            nodes=[],
            pid=os.getpid(),
            error=None,
            color=color,
            agents=agents,
            start_at=format_start_at(scheduled_for),
        )
        if not wait_until(scheduled_for, should_stop=lambda: _run_discarded(root, run_id)):
            return {"ok": False, "code": 130, "cancelled": True}
    fields = {
        "status": "running",
        "node": None,
        "pid": os.getpid(),
        "error": None,
        "color": color,
        "agents": agents,
    }
    write_state(root, run_id, **fields)
    project["run_id"] = run_id
    # Run IDs may be reused. Outputs from a previous execution never satisfy
    # an input until that producer has successfully completed in this run.
    project["_completed_outputs"] = set()
    lock = threading.Lock()
    project["_lock"] = lock
    reset_runtime()
    running = set()
    dialog_cancelled = threading.Event()
    graph = outgoing_map(workflow)
    merges = {}
    by_name = {}
    for item in workflow.get("agents") or []:
        if isinstance(item, dict) and isinstance(item.get("name"), str):
            by_name[item["name"]] = item

    def abort_merges():
        with lock:
            for state in merges.values():
                released = state.get("released")
                if released is not None:
                    released.set()

    def join_merge(name):
        # AND-join / thread barrier: every connected incoming branch parks here.
        # The last arrival releases the waiters and is the only thread that
        # continues past Merge, so later modules see every branch output.
        parties = incoming_count(workflow, name)
        if parties < 2:
            raise EngineError(
                "Merge {name} needs at least two incoming connections.".replace(
                    "{name}", name
                )
            )
        with lock:
            state = merges.get(name)
            if state is None:
                state = {"parties": parties, "waiting": 0, "released": threading.Event()}
                merges[name] = state
            if is_cancelled():
                state["released"].set()
                return False
            state["waiting"] += 1
            last = state["waiting"] >= state["parties"]
            if last:
                state["released"].set()
        if last:
            return not is_cancelled()
        while not state["released"].wait(0.05):
            if is_cancelled():
                abort_merges()
                return False
        return False

    def mark_running(name, active):
        with lock:
            if active and name:
                running.add(name)
            elif name in running:
                running.discard(name)
            live = sorted(running)
            write_state(
                root,
                run_id,
                status="running",
                node=live[0] if live else None,
                nodes=live,
                pid=os.getpid(),
                agents=agents,
            )

    def run_from(name, stack):
        if not name:
            return
        if name == STOP:
            # Stop is a sink: this path ends here. Sibling branches keep running
            # so several incoming arcs can join at Stop without aborting each other.
            return
        if is_halted():
            return
        if name in stack:
            raise EngineError("The workflow has a cycle.")
        node = by_name.get(name)
        if not node:
            raise EngineError("The workflow does not reach stop.")
        nxts = graph.get(name) or []
        node_type = node.get("type") or "llm"
        if node_type == "parallel":
            targets = [target for _pin, target in nxts if target]
            if len(targets) < 2:
                raise EngineError(
                    "Parallel {name} needs at least two outgoing connections.".replace(
                        "{name}", name
                    )
                )
            errors = []

            def worker(target, inherited):
                try:
                    run_from(target, inherited)
                except Exception as error:
                    request_cancel()
                    abort_merges()
                    if is_halted():
                        return
                    with lock:
                        errors.append(error)

            threads = [
                threading.Thread(target=worker, args=(target, stack | {name}))
                for target in targets
            ]
            for thread in threads:
                thread.start()
            for thread in threads:
                thread.join()
            if is_halted():
                return
            if errors:
                first = errors[0]
                if isinstance(first, EngineError):
                    raise first
                raise EngineError(str(first))
            return
        if node_type == "merge":
            mark_running(name, True)
            proceed = join_merge(name)
            mark_running(name, False)
            if not proceed or is_halted():
                return
            if nxts:
                run_from(nxts[0][1], stack | {name})
            return
        if node_type == "if":
            mark_running(name, True)
            result = execute_node(project, name)
            mark_running(name, False)
            if is_halted():
                return
            if result.get("code") not in (0, None):
                raise EngineError(result.get("stderr") or "Execution failed.")
            chosen = result.get("output") if result.get("output") in ("true", "false") else "false"
            targets = [target for pin, target in nxts if pin == chosen and target]
            if not targets:
                branch = "IF (true)" if chosen == "true" else "ELSE (false)"
                raise EngineError(
                    "If {name} has no outgoing connection for {branch}.".replace(
                        "{name}", name
                    ).replace("{branch}", branch)
                )
            run_from(targets[0], stack | {name})
            return
        mark_running(name, True)
        on_context = None
        if node_type == "llm":
            total = context_window_for_model(node.get("provider"), node.get("model"))
            with lock:
                agents[name] = {"used": 0, "total": int(total or 0)}
            def on_context(used, total, _name=name):
                with lock:
                    previous = agents.get(_name) or {}
                    agents[_name] = {
                        **previous,
                        "used": int(used or 0),
                        "total": int(total or previous.get("total") or 0),
                    }
                    write_state(
                        root,
                        run_id,
                        status="running",
                        node=_name,
                        nodes=sorted(running),
                        pid=os.getpid(),
                        agents=agents,
                    )

        def on_role(appearance):
            with lock:
                agents[name] = {**(agents.get(name) or {}), **appearance}
                write_state(root, run_id, status="running", node=name,
                            nodes=sorted(running), pid=os.getpid(), agents=agents)

        result = execute_node(project, name, on_context=on_context,
                              on_role=on_role if node_type == "llm" else None)
        ctx = result.get("context") if isinstance(result, dict) else None
        if node_type == "llm" and isinstance(ctx, dict):
            with lock:
                previous = agents.get(name) or {}
                agents[name] = {
                    **previous,
                    "used": int(ctx.get("used") or previous.get("used") or 0),
                    "total": int(ctx.get("total") or previous.get("total") or 0),
                }
        code = result.get("code")
        mark_running(name, False)
        if node_type == "print" and result.get("cancelled"):
            dialog_cancelled.set()
            request_halt()
            return
        if is_halted():
            return
        if code not in (0, None):
            raise EngineError(result.get("stderr") or "Execution failed.")
        if nxts:
            run_from(nxts[0][1], stack | {name})

    try:
        starts = graph.get(START) or []
        if not starts:
            raise EngineError("Start must have an outgoing connection.")
        run_from(starts[0][1], set())
        if dialog_cancelled.is_set():
            write_state(root, run_id, status="stopped", node=None, nodes=[],
                        pid=os.getpid(), error=None, agents=agents)
            return {"ok": False, "code": 130, "cancelled": True}
        write_state(
            root,
            run_id,
            status="ok",
            node=None,
            pid=os.getpid(),
            error=None,
            agents=agents,
        )
        return {"ok": True, "code": 0}
    except EngineError as error:
        write_state(
            root,
            run_id,
            status="error",
            pid=os.getpid(),
            error=str(error),
            agents=agents,
        )
        raise
    finally:
        finish_workflow()
        reset_runtime()
