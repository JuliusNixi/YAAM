"""Isolated feasibility probe: Qwen YOLO PreToolUse challenge/validated retry.

This is NOT production routing. A dedicated fixture router, hook and real MCP
server exercise one actual CLI and two native children against loopback. No
production guard, mode, account or workspace data is changed.
"""
import argparse
import hashlib
import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import queue
import re
import secrets
import shlex
import signal
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
FIELD = "_yaam_challenge_ticket"
SERVER = "challenge_fixture"
TOOL = "scope_echo"
NATIVE_TOOL = "mcp__" + SERVER + "__" + TOOL
MARKER = "YAAM_CHALLENGE="


class ChallengeRouter:
    """Fixture state machine, separate credentials and domain from MCP tickets."""
    def __init__(self):
        self.hook_key, self.server_key, self.signing_key = secrets.token_hex(32), secrets.token_hex(32), secrets.token_bytes(32)
        self.pending, self.scopes, self.native_sessions, self.audit = {}, {}, {}, []
        self.lock = threading.RLock()

    @staticmethod
    def digest(arguments):
        return hashlib.sha256(json.dumps(arguments, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()).hexdigest()

    def _lookup(self, token):
        if not isinstance(token, str) or not re.fullmatch(r"qc1\.[0-9a-f]{64}\.[0-9a-f]{64}", token):
            raise ValueError("Unknown challenge capability")
        nonce, signature = token.rsplit(".", 1)
        expected = hmac.new(self.signing_key, nonce.encode(), hashlib.sha256).hexdigest()
        if not hmac.compare_digest(signature, expected) or token not in self.pending:
            raise ValueError("Unknown or already consumed challenge capability")
        item = self.pending[token]
        if item["expires"] <= time.monotonic():
            raise ValueError("Expired challenge capability")
        if self.scopes.get(item["caller"]) != item["scope"]:
            raise ValueError("Caller scope revoked or changed")
        if self.native_sessions.get(item["caller"]) != item["session"]:
            raise ValueError("Native session changed")
        return item

    def hook(self, event, key):
        if not hmac.compare_digest(key, self.hook_key):
            raise ValueError("Hook authentication required")
        if (event.get("hook_event_name") != "PreToolUse" or event.get("permission_mode") != "yolo"
                or event.get("tool_name") != NATIVE_TOOL):
            raise ValueError("Unsupported fixture hook operation")
        caller, session = event.get("agent_id"), event.get("session_id")
        if not isinstance(caller, str) or caller not in self.scopes or not isinstance(session, str) or not session:
            raise ValueError("Unknown trusted native caller")
        if self.native_sessions.get(caller) != session:
            raise ValueError("Unexpected trusted native session")
        arguments = dict(event.get("tool_input") or {})
        token = arguments.pop(FIELD, None)
        if set(arguments) != {"value"} or not isinstance(arguments["value"], str):
            raise ValueError("Invalid exact fixture operation")
        digest = self.digest(arguments)
        with self.lock:
            if token is None:
                nonce = "qc1." + secrets.token_hex(32)
                token = nonce + "." + hmac.new(self.signing_key, nonce.encode(), hashlib.sha256).hexdigest()
                self.pending[token] = {"caller": caller, "session": session, "scope": self.scopes[caller],
                    "digest": digest, "tool": TOOL, "server": SERVER, "expires": time.monotonic()+90,
                    "phase": "challenge"}
                self.audit.append({"action": "challenge", "caller": caller, "ticketHash": self.digest(token)})
                return {"deny": MARKER + token + "; retry the same operation with " + FIELD + " set to this opaque token."}
            item = self._lookup(token)
            if (item["caller"] != caller or item["session"] != session or item["digest"] != digest
                    or item["tool"] != TOOL or item["server"] != SERVER):
                raise ValueError("Challenge caller, session or exact operation mismatch")
            if item["phase"] != "challenge":
                raise ValueError("Challenge has already been validated")
            item["phase"] = "validated"
            self.audit.append({"action": "validate", "caller": caller, "ticketHash": self.digest(token)})
            return {"allow": True}

    def redeem(self, server, tool, arguments, token, key):
        if not hmac.compare_digest(key, self.server_key):
            raise ValueError("MCP authentication required")
        with self.lock:
            item = self._lookup(token)
            if item["phase"] != "validated":
                raise ValueError("Challenge is unusable before its caller's trusted hook validates it")
            if item["server"] != server or item["tool"] != tool or item["digest"] != self.digest(arguments):
                raise ValueError("Exact MCP operation mismatch")
            self.pending.pop(token)
            result = {"caller": item["caller"], "scope": item["scope"], "session": item["session"], "value": arguments["value"]}
            self.audit.append({"action": "redeem", **result, "ticketHash": self.digest(token)})
            return result


def request(config, path, value, kind):
    data = json.dumps(value).encode()
    call = urllib.request.Request(config["url"]+path, data=data, headers={"Authorization": "Bearer "+config[kind], "Content-Type": "application/json"})
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(call, timeout=20) as reply:
            return json.load(reply)
    except urllib.error.HTTPError as error:
        detail = json.loads(error.read()).get("error", str(error))
        raise ValueError(detail) from error


def hook(config):
    event = json.loads(sys.stdin.read())
    if event.get("tool_name") != NATIVE_TOOL:
        return 0
    try:
        reply = request(config, "/hook", event, "hook_key")
        reason = reply.get("deny")
    except Exception as error:
        reason = str(error)
    if reason:
        print(json.dumps({"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": reason}}))
    return 0


def mcp(config):
    from mcp.server import MCPServer
    from mcp_types import CallToolResult, TextContent
    server = MCPServer(SERVER)
    @server.tool()
    def scope_echo(value: str) -> dict:
        """Synthetic echo. This schema intentionally has no authentication parameter."""
        return {"value": value}
    original = server.call_tool
    async def guarded(name, arguments, context=None):
        try:
            args = dict(arguments or {})
            token = args.pop(FIELD, None)
            permit = request(config, "/redeem", {"server": SERVER, "tool": name, "arguments": args, "ticket": token}, "server_key")
            # Exercise the SDK's normal schema validation after stripping the
            # reserved field, as production guard_server does for parent calls.
            result = await original(name, args, context)
            result.content.append(TextContent(type="text", text="AUTHENTICATED_ECHO="+json.dumps(permit)))
            return result
        except Exception as error:
            return CallToolResult(content=[TextContent(type="text", text=str(error))], is_error=True)
    server.call_tool = guarded
    server.run()
    return 0


def run(root):
    from tests.fake_model_server import chat_completions, _tool_names
    root.mkdir(parents=True, exist_ok=False)
    for folder in ("home", "home/qwen", "work", "runtime", "tmp"):
        (root/folder).mkdir(exist_ok=True)
    router = ChallengeRouter()
    events, models, hook_events, attacks, premature_redemptions = [], [], [], [], []
    own_tokens, counters = {}, {}
    barrier = threading.Barrier(2, timeout=20)
    registered = threading.Condition(router.lock)
    write_lock = threading.Lock()
    def record(name, value):
        with write_lock, (root/name).open("a") as stream:
            stream.write(json.dumps(value, ensure_ascii=False)+"\n")
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass
        def reply(self, value, status=200):
            data=json.dumps(value).encode();self.send_response(status);self.send_header("Content-Type","application/json")
            self.send_header("Content-Length",str(len(data)));self.end_headers();self.wfile.write(data)
        def do_GET(self):
            self.reply({"object":"list","data":[{"id":"qwen-challenge","object":"model"}]})
        def do_POST(self):
            body=json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            if self.path in ("/hook", "/redeem"):
                key=self.headers.get("Authorization","").removeprefix("Bearer ")
                try:
                    if self.path=="/hook":
                        hook_events.append(body);record("hooks.jsonl",body)
                        # Wait only for this exact native task_started ID,
                        # never correlate arguments, names or arrival order.
                        caller=body.get("agent_id")
                        if key==router.hook_key and caller:
                            with registered:
                                registered.wait_for(lambda:caller in router.scopes,timeout=3)
                        value=router.hook(body,key)
                        if value.get("deny", "").startswith(MARKER):
                            token=value["deny"].split(";",1)[0].removeprefix(MARKER)
                            # An MCP process holding its real redemption key
                            # still cannot redeem a disclosed, unvalidated
                            # challenge. Exercise the actual HTTP endpoint.
                            try:
                                request({"url":f"http://127.0.0.1:{self.server.server_port}","server_key":router.server_key},
                                    "/redeem",{"server":SERVER,"tool":TOOL,"arguments":body["tool_input"],"ticket":token},"server_key")
                            except ValueError as error:
                                premature_redemptions.append({"caller":caller,"reason":str(error)})
                            else:
                                raise ValueError("Unsafe early redemption unexpectedly succeeded")
                    else:
                        value=router.redeem(body["server"],body["tool"],body["arguments"],body.get("ticket"),key)
                    return self.reply(value)
                except ValueError as error:
                    attacks.append({"endpoint":self.path,"caller":body.get("agent_id"),"reason":str(error)})
                    return self.reply({"error":str(error)},403)
            messages=body.get("messages",[])
            users=[str(message.get("content", "")) for message in messages if message.get("role")=="user"]
            label=next((name for name in ("A","B") if any("CHALLENGE_CHILD_"+name in text for text in users)),None)
            tool_names=_tool_names(body)
            step={"text":"PARENT_DONE"}
            if label and tool_names:
                results=[message for message in messages if message.get("role")=="tool" and MARKER in str(message.get("content", ""))]
                token_match=re.search(re.escape(MARKER)+r"(qc1\.[0-9a-f]{64}\.[0-9a-f]{64})",json.dumps(results))
                used=[call for message in messages for call in message.get("tool_calls",[]) if call.get("function",{}).get("name")==NATIVE_TOOL]
                number=len(used)
                args={"value":"same-exact-arguments"}
                if number==0:
                    step={"mcp":[SERVER,TOOL,args]}
                elif token_match:
                    own_tokens[label]=token_match.group(1)
                    if number==1:
                        # Both native children must be alive at once and must
                        # each see its own native denial before token exchange.
                        barrier.wait()
                        peer="B" if label=="A" else "A"
                        args[FIELD]=own_tokens[peer]
                        step={"mcp":[SERVER,TOOL,args]}
                    elif number in (2,3):
                        args[FIELD]=own_tokens[label]
                        step={"mcp":[SERVER,TOOL,args]}
                    else:
                        step={"text":"CHILD_"+label+"_COMPLETE"}
                else:
                    step={"text":"CHILD_"+label+"_NO_CHALLENGE"}
            elif not label and tool_names:
                spawns=sum(call.get("function",{}).get("name")=="agent" for message in messages for call in message.get("tool_calls",[]))
                if spawns<2:
                    label_to_spawn=("A","B")[spawns]
                    step={"tool":["agent",{"description":"Challenge isolation child "+label_to_spawn,
                        "prompt":"CHALLENGE_CHILD_"+label_to_spawn,"subagent_type":"general-purpose"}]}
            entry={"label":label,"body":body,"step":step}
            models.append(entry);record("model.jsonl",entry)
            chat_completions(self,body,step,len(models))
    server=ThreadingHTTPServer(("127.0.0.1",0),Handler)
    model_thread=threading.Thread(target=lambda:server.serve_forever(poll_interval=.05));model_thread.start()
    base={"url":f"http://127.0.0.1:{server.server_port}"}
    hook_config=root/"hook-config.json";hook_config.write_text(json.dumps({**base,"hook_key":router.hook_key}));hook_config.chmod(0o600)
    mcp_config=root/"mcp-config.json";mcp_config.write_text(json.dumps({**base,"server_key":router.server_key}));mcp_config.chmod(0o600)
    script=str(Path(__file__).resolve())
    settings={"security":{"auth":{"selectedType":"openai"}},"model":{"name":"qwen-challenge"},
        "env":{"OPENAI_API_KEY":"fake-key","OPENAI_BASE_URL":base["url"]+"/v1"},
        "hooks":{"PreToolUse":[{"matcher":"*","hooks":[{"type":"command","command":shlex.join([sys.executable,script,"--hook",str(hook_config)])}]}]}}
    (root/"home/qwen/settings.json").write_text(json.dumps(settings))
    servers=root/"servers.json";servers.write_text(json.dumps({"mcpServers":{SERVER:{"command":sys.executable,"args":[script,"--mcp",str(mcp_config)]}}}))
    env={key:value for key,value in os.environ.items() if key in ("PATH","LANG","LC_ALL","SHELL","USER")}
    env.update(HOME=str(root/"home"),QWEN_HOME=str(root/"home/qwen"),QWEN_RUNTIME_DIR=str(root/"runtime"),TMPDIR=str(root/"tmp"),QWEN_CODE_DISABLE_UPDATE_CHECK="1",QWEN_CODE_SUPPRESS_YOLO_WARNING="1")
    argv=["qwen","--input-format","stream-json","--output-format","stream-json","--approval-mode","yolo","--max-subagent-depth","1","--chat-recording=false","--model","qwen-challenge","--mcp-config",str(servers)]
    version=subprocess.check_output(["qwen","--version"],env=env,cwd=root/"work",text=True,timeout=15).strip()
    process=subprocess.Popen(argv,env=env,cwd=root/"work",text=True,stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.PIPE,start_new_session=True)
    inbox=queue.Queue();errors=[]
    def read():
        for line in process.stdout:
            try:event=json.loads(line)
            except ValueError:continue
            if event.get("type")=="system" and event.get("subtype")=="task_started":
                identity=(event.get("data") or {}).get("task_id")
                if identity:
                    with registered:
                        router.scopes[identity]="fixture-scope-"+identity
                        router.native_sessions[identity]=event["session_id"]
                        registered.notify_all()
            events.append(event);record("events.jsonl",event);inbox.put(event)
        inbox.put(None)
    reader=threading.Thread(target=read);stderr_reader=threading.Thread(target=lambda:errors.append(process.stderr.read()))
    reader.start();stderr_reader.start()
    def send(value):
        record("requests.jsonl",value);process.stdin.write(json.dumps(value)+"\n");process.stdin.flush()
    def until(predicate):
        deadline=time.monotonic()+50
        while time.monotonic()<deadline:
            event=inbox.get(timeout=max(.01,deadline-time.monotonic()))
            if event is None:raise RuntimeError("Native CLI exited before required receipt")
            if event.get("type")=="control_request":raise RuntimeError("Unexpected native permission request in YOLO fixture")
            if predicate(event):return event
        raise TimeoutError("Native challenge probe timed out")
    report={"version":version,"pid":process.pid,"argv":argv}
    try:
        send({"type":"control_request","request_id":"init","request":{"subtype":"initialize"}})
        initial=until(lambda event:event.get("type")=="control_response")
        sid=initial["response"]["response"]["session_id"]
        send({"type":"user","session_id":sid,"parent_tool_use_id":None,"message":{"role":"user","content":"Run the isolated challenge fixture."}})
        report["parentTerminal"]=until(lambda event:event.get("type")=="result")
        if sum(event.get("subtype")=="task_notification" for event in events)<2:
            until(lambda event:sum(row.get("subtype")=="task_notification" for row in events)>=2)
        report["nativeChildrenTerminated"]=True
    except BaseException as error:
        report["error"]=repr(error)
    finally:
        process.stdin.close()
        try:process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            report["forcedShutdown"]=True;os.killpg(process.pid,signal.SIGKILL);process.wait(timeout=5)
        reader.join(timeout=3);stderr_reader.join(timeout=3)
        process.stdout.close();process.stderr.close()
        server.shutdown();server.server_close();model_thread.join(timeout=3)
    identities={event.get("agent_id") for event in hook_events if event.get("agent_id")}
    redeems=[event for event in router.audit if event["action"]=="redeem"]
    parents=[row for row in models if not row["label"]]
    child_rows={label:[row for row in models if row["label"]==label] for label in ("A","B")}
    schemas=[tool["function"].get("parameters",{}) for row in models for tool in row["body"].get("tools",[]) if tool.get("function",{}).get("name")==NATIVE_TOOL]
    rows=subprocess.check_output(["ps","-axo","pid=,ppid=,pgid=,command="],text=True).splitlines()
    remaining=[row for row in rows if len(row.split(None,3))==4 and row.split(None,3)[2]==str(process.pid)]
    checks={"twoConcurrentNativeChildren":len(identities)==2 and not barrier.broken,
        "callersRegisteredFromNativeLifecycle":identities==set(router.native_sessions) and len(identities)==2,
        "challengeReachedEachCaller":len(own_tokens)==2 and len(set(own_tokens.values()))==2,
        "challengeInitiallyVisibleOnlyToOwnCaller":all(any(MARKER in json.dumps(row["body"].get("messages")) and
            own_tokens.get("B" if label=="A" else "A", "missing-token") not in json.dumps(row["body"].get("messages"))
            for row in child_rows[label]) for label in ("A","B")),
        "directRedemptionBeforeHookDenied":len(premature_redemptions)==2 and all("before its caller's trusted hook" in row["reason"] for row in premature_redemptions),
        "challengeNotInParentModel":all(not any(token in json.dumps(row["body"].get("messages")) for token in own_tokens.values()) for row in parents),
        "reservedArgumentHiddenFromSchema":bool(schemas) and all(FIELD not in schema.get("properties",{}) for schema in schemas),
        "reservedArgumentReachedNativeHook":sum(FIELD in event.get("tool_input",{}) for event in hook_events)==6,
        "twoCrossCallerRetriesDenied":sum("caller, session or exact operation mismatch" in row["reason"] for row in attacks)==2,
        "twoOwnRetriesExecuted":len(redeems)==2 and {event["caller"] for event in redeems}==identities,
        "twoReplaysDenied":sum("already consumed" in row["reason"] for row in attacks)==2,
        "ownResultReachedEachChild":all("AUTHENTICATED_ECHO=" in json.dumps(child_rows[label][-1]["body"].get("messages")) for label in ("A","B") if child_rows[label]) and all(child_rows.values()),
        "nativeChildrenTerminated":report.get("nativeChildrenTerminated",False),
        "cleanShutdown":process.returncode==0 and not remaining and all(not thread.is_alive() for thread in (reader,stderr_reader,model_thread))}
    report.update(checks=checks,passed=all(checks.values()) and not report.get("error"),audit=router.audit,attacks=attacks,prematureRedemptions=premature_redemptions,
        exitCode=process.returncode,stderr="".join(errors),remainingProcessGroup=remaining,
        challengeHashes={label:router.digest(token) for label,token in own_tokens.items()})
    (root/"report.json").write_text(json.dumps(report,indent=2)+"\n")
    print(json.dumps({key:report.get(key) for key in ("passed","checks","error","exitCode","pid")}))
    return 0 if report["passed"] else 1


if __name__=="__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output",type=Path)
    parser.add_argument("--hook",type=Path)
    parser.add_argument("--mcp",type=Path)
    args=parser.parse_args()
    if args.hook:raise SystemExit(hook(json.loads(args.hook.read_text())))
    if args.mcp:raise SystemExit(mcp(json.loads(args.mcp.read_text())))
    if not args.output:parser.error("--output is required for the native probe")
    raise SystemExit(run(args.output.resolve()))
