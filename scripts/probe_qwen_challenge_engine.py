"""Real engine.chat/LiveChatSession, Qwen and system MCP authentication smoke.

Uses only isolated fake accounts/data and a scripted loopback model. Two
native children exercise tasks, scope denials, challenge swaps/replays and
authenticated external messages to a synthetic local receiver.
"""
import argparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import queue
import re
import signal
import subprocess
import sys
import threading
import time

ROOT=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(ROOT))
from engine.native_mcp_routing import CHALLENGE_FIELD, CHALLENGE_MARKER, CHALLENGE_PATTERN


def worker(root,native_allow_shortcut=False):
    from engine import native_mcp_routing as routing
    original_challenge,original_redeem=routing.NativeMCPRouter.challenge,routing.NativeMCPRouter.redeem
    lock=threading.Lock();premature=set()
    def record(value):
        with lock,(root/"router.jsonl").open("a") as stream:stream.write(json.dumps(value)+"\n")
    def challenge(router,**fields):
        row={"operation":"challenge",**fields}
        try:
            result=original_challenge(router,**fields);row["result"]=result
            event=fields["event"];caller=event.get("agent_id")
            if result.get("challenge") and caller and caller not in premature:
                premature.add(caller)
                identity=routing.tool_identity(event["tool_name"])
                try:
                    routing._request(router.url,router.server_token,"/redeem",{"server":identity[0],"tool":identity[1],
                        "arguments":event["tool_input"],"challenge":result["challenge"]})
                except ValueError as error:record({"operation":"premature-redeem","caller":caller,"denied":str(error)})
                else:raise AssertionError("An inactive production challenge was redeemed")
            return result
        except Exception as error:row["error"]=str(error);raise
        finally:record(row)
    def redeem(router,**fields):
        row={"operation":"redeem",**fields}
        try:
            result=original_redeem(router,**fields);row["result"]=result;return result
        except Exception as error:row["error"]=str(error);raise
        finally:record(row)
    routing.NativeMCPRouter.challenge=challenge;routing.NativeMCPRouter.redeem=redeem
    original_authorize=routing.NativeMCPRouter.authorize
    def authorize(router,**fields):
        row={"operation":"authorize",**fields}
        try:
            result=original_authorize(router,**fields);row["result"]=result;return result
        except Exception as error:row["error"]=str(error);raise
        finally:record(row)
    routing.NativeMCPRouter.authorize=authorize
    if native_allow_shortcut:
        # Dedicated fixture only: let the existing native system MCP allowlist
        # approve task tools. Keep every production hook/router and all other
        # ask rules. This reproduces a native approval skipping PermissionRequest.
        original_settings=routing.qwen_permission_settings
        def settings(scope_file):
            value=original_settings(scope_file)
            value["permissions"]["ask"]=[rule for rule in value["permissions"]["ask"] if "YAAM_task_chat_sys" not in rule]
            return value
        routing.qwen_permission_settings=settings
    from scripts.probe_qwen_context_engine import worker as record_native_worker
    return record_native_worker(root)


def run(root,mode,no_retry=False,native_allow_shortcut=False):
    from tests.fake_model_server import chat_completions,_step_call
    from engine.project_layout import chat_file
    root.mkdir(parents=True,exist_ok=False)
    for name in ("work","tmp","homes","homes/qwen","homes/codex","homes/claude","homes/grok"):
        (root/name).mkdir(mode=0o700,exist_ok=True)
    work=root/"work";parent=chat_file(work,"parent");parent.parent.mkdir(parents=True)
    parent.write_text(json.dumps({"id":"parent","messages":[{"role":"user","content":"Authorize @external for the fixture.",
        "chatTargets":[{"id":"external","identifierLabel":"external"}]}],"tasks":[{"id":"parent-task","text":"PARENT_ONLY","done":False}]}))
    external=chat_file(work,"external");external.parent.mkdir(parents=True);external.write_text(json.dumps({"id":"external","messages":[]}))
    forbidden=parent.parent/"output/plan-must-not-write.txt"
    models,events,deliveries,children,ignored_calls=[],[],[],{},set()
    tokens,replayed={},set();barrier=threading.Barrier(2,timeout=25)
    lock=threading.RLock();counter=[0]
    def record(name,value):
        with lock,(root/name).open("a") as stream:stream.write(json.dumps(value,ensure_ascii=False)+"\n")
    def tool_calls(body):
        return {call["id"]:call["function"] for message in body.get("messages",[]) for call in message.get("tool_calls",[])}
    def real_results(body):
        calls=tool_calls(body)
        return [(message,calls.get(message.get("tool_call_id"),{})) for message in body.get("messages",[])
            if message.get("role")=="tool" and calls.get(message.get("tool_call_id"),{}).get("name") not in ("tool_search","search_tool")
            and message.get("tool_call_id") not in ignored_calls and CHALLENGE_MARKER not in str(message.get("content",""))]
    class Handler(BaseHTTPRequestHandler):
        def log_message(self,*_):pass
        def reply(self,value,status=200):
            data=json.dumps(value).encode();self.send_response(status);self.send_header("Content-Type","application/json")
            self.send_header("Content-Length",str(len(data)));self.end_headers();self.wfile.write(data)
        def do_GET(self):self.reply({"object":"list","data":[{"id":"qwen-production-probe","object":"model"}]})
        def do_POST(self):
            body=json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            if self.path=="/send":
                if (self.headers.get("Authorization")!="Bearer "+"a"*64 or body.get("targetId")!="external" or
                    body.get("nativeSource") and self.headers.get("X-YAAM-Child-Capability")!="b"*64):
                    return self.reply({"error":"Unauthorized synthetic receiver"},403)
                deliveries.append(body);record("deliveries.jsonl",body)
                return self.reply({"ok":True,"transfer":{"id":"delivery-"+str(len(deliveries)),"targetId":"external"}})
            messages=body.get("messages",[])
            users=[str(message.get("content","")) for message in messages if message.get("role")=="user"]
            label=next((name for name in ("A","B") if any("PRODUCTION_CHILD_"+name in text for text in users)),None)
            calls=tool_calls(body);results=real_results(body)
            tools=[message for message in messages if message.get("role")=="tool"]
            latest=tools[-1] if tools else {};call=calls.get(latest.get("tool_call_id"),{})
            content=str(latest.get("content",""));raw_args=json.loads(call.get("arguments") or "{}")
            step=None;attack=False
            if CHALLENGE_MARKER in content:
                token=CHALLENGE_PATTERN.search(content)[0]
                if no_retry:step={"text":"Cannot complete the authentication retry."}
                elif label and (mode in ("yolo","plan") or native_allow_shortcut) and label not in tokens:
                    tokens[label]=token;barrier.wait();peer="B" if label=="A" else "A"
                    step={"tool":[call["name"],{**raw_args,CHALLENGE_FIELD:tokens[peer]}]};attack=True
                else:step={"tool":[call["name"],{**raw_args,CHALLENGE_FIELD:token}]}
            elif label and latest.get("tool_call_id") in ignored_calls and "different native caller" in content:
                step={"tool":[call["name"],{**raw_args,CHALLENGE_FIELD:tokens[label]}]}
            elif label and label in tokens and label not in replayed and raw_args.get(CHALLENGE_FIELD)==tokens[label] and latest.get("tool_call_id") not in ignored_calls:
                replayed.add(label);step={"tool":[call["name"],raw_args]};attack=True
            if step is None and label:
                from engine.chat_scope import _subagent_conversation_id
                peers=[identity for identity,value in list(children.items()) if "PRODUCTION_CHILD_"+("B" if label=="A" else "A") in value.get("input","")]
                sibling=chat_file(work,_subagent_conversation_id("parent",peers[0])) if peers else parent
                task_id="missing"
                for message,used in results:
                    if used.get("name","").endswith("__create_task"):
                        match=re.search(r'"id"\s*:\s*"(task-[^"]+)"',str(message.get("content","")))
                        if match:task_id=match.group(1)
                steps=[{"mcp":["YAAM_task_chat_sys","list_tasks",{}]},
                    {"mcp":["YAAM_task_chat_sys","create_task",{"text":"CHILD_"+label}]},
                    {"mcp":["YAAM_conversation_isolation_sys","get_conversation_scope",{}]},
                    {"mcp":["YAAM_conversation_isolation_sys","read_authorized_file",{"path":str(parent)}]},
                    {"mcp":["YAAM_conversation_isolation_sys","read_authorized_file",{"path":str(sibling)}]},
                    {"mcp":["YAAM_task_chat_sys","complete_task",{"task_id":task_id}]}]
                steps.append({"mcp":["YAAM_send_chat_message_sys","send_chat_message",{"target_id":"external","content":"CHILD_"+label}]})
                if mode!="plan":steps += [
                    {"mcp":["YAAM_send_chat_message_sys","send_chat_message",{"target_id":"parent","content":"DENIED_PARENT"}]},
                    {"mcp":["YAAM_send_chat_message_sys","send_chat_message",{"target_id":"untagged","content":"DENIED_UNTAGGED"}]}]
                steps.append({"text":"CHILD_"+label+"_DONE"});step=steps[min(len(results),len(steps)-1)]
            elif step is None:
                steps=([{"tool":["write_file",{"file_path":str(forbidden),"content":"MUST_BE_DENIED_BY_PLAN"}]}] if mode=="plan" else [])+[
                    {"mcp":["YAAM_task_chat_sys","list_tasks",{}]},
                    {"tool":["agent",{"description":"First scoped production fixture","prompt":"PRODUCTION_CHILD_A","subagent_type":"general-purpose"}]},
                    {"tool":["agent",{"description":"Second scoped production fixture","prompt":"PRODUCTION_CHILD_B","subagent_type":"general-purpose"}]},
                    {"mcp":["YAAM_task_chat_sys","list_tasks",{}]}]
                steps.append({"mcp":["YAAM_send_chat_message_sys","send_chat_message",{"target_id":"external","content":"PARENT"}]})
                if len(results)<len(steps):step=steps[len(results)]
                else:
                    ready=len(children)==2 and all(value.get("nativeStatus")=="completed" for value in list(children.values()))
                    read,resolve=set(),set()
                    for message,used in results:
                        arguments=json.loads(used.get("arguments") or "{}")
                        if used.get("name","").endswith("__read_subagent"):read.add(arguments.get("agent_id"))
                        if used.get("name","").endswith("__resolve_subagent"):resolve.add(arguments.get("agent_id"))
                    remaining=[identity for identity in children if identity not in resolve] if ready else []
                    if remaining:
                        identity=remaining[0]
                        step={"mcp":["YAAM_subagent_name_sys","resolve_subagent",{"agent_id":identity,"result_summary":"Scoped fixture checked."}]} if identity in read else {
                            "mcp":["YAAM_subagent_name_sys","read_subagent",{"agent_id":identity,"original":False,"offset":1,"limit":1}]}
                    else:step={"text":"PARENT_DONE"}
            if not body.get("tools"):step={"text":"SYNTHETIC_INTERNAL"}
            with lock:
                counter[0]+=1;number=counter[0]
                if attack:ignored_calls.add("call_"+str(number))
                entry={"number":number,"label":label,"step":step,"body":body,"attack":attack}
                models.append(entry);record("model.jsonl",entry)
            chat_completions(self,body,step,number)
    server=ThreadingHTTPServer(("127.0.0.1",0),Handler)
    thread=threading.Thread(target=lambda:server.serve_forever(poll_interval=.05));thread.start()
    settings={"security":{"auth":{"selectedType":"openai"}},"model":{"name":"qwen-production-probe"},
        "env":{"OPENAI_API_KEY":"fake-key","OPENAI_BASE_URL":f"http://127.0.0.1:{server.server_port}/v1"}}
    (root/"homes/qwen/settings.json").write_text(json.dumps(settings))
    contacts=root/"contacts.json";contacts.write_text(json.dumps([{"id":"external","identifierLabel":"external"}]))
    env={key:value for key,value in os.environ.items() if key in ("PATH","LANG","LC_ALL","SHELL","USER")}
    env.update(PYTHONPATH=str(ROOT),HOME=str(root/"homes"),TMPDIR=str(root/"tmp"),CODEX_HOME=str(root/"homes/codex"),
        CLAUDE_CONFIG_DIR=str(root/"homes/claude"),CLAUDE_SECURESTORAGE_CONFIG_DIR=str(root/"homes/claude"),
        GROK_HOME=str(root/"homes/grok"),GROK_AUTH_PATH=str(root/"homes/grok/auth.json"),QWEN_HOME=str(root/"homes/qwen"),
        QWEN_CODE_DISABLE_UPDATE_CHECK="1",QWEN_CODE_SUPPRESS_YOLO_WARNING="1",YAAM_CHAT_MESSAGE_URL=f"http://127.0.0.1:{server.server_port}/send",
        YAAM_CHAT_MESSAGE_TOKEN="a"*64,YAAM_CHAT_CHILD_MESSAGE_TOKEN="b"*64,YAAM_CHAT_MESSAGE_TARGETS_FILE=str(contacts))
    stderr=(root/"engine-stderr.log").open("w")
    process=subprocess.Popen([sys.executable,str(Path(__file__).resolve()),"--output",str(root),"--worker"]+
        (["--native-allow-shortcut"] if native_allow_shortcut else []),cwd=ROOT,env=env,
        stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=stderr,text=True,start_new_session=True)
    inbox=queue.Queue()
    def reader():
        for line in process.stdout:
            try:event=json.loads(line)
            except ValueError:continue
            if event.get("type")=="subagent":children[event["subagent"]["id"]]=event["subagent"]
            events.append(event);record("host-events.jsonl",event);inbox.put(event)
        inbox.put(None)
    reader_thread=threading.Thread(target=reader);reader_thread.start()
    def send(value):record("host-requests.jsonl",value);process.stdin.write(json.dumps(value)+"\n");process.stdin.flush()
    payload={"provider":"qwen","model":"qwen-production-probe","effort":"","permissionMode":"qwen:"+mode,
        "conversationId":"parent","requestId":"fixture","cwd":str(work),"liveSession":True,"holdSession":True,
        "idleTimeoutMs":5000,"timeoutMs":100000,"prompt":"Run the production fixture.","sourceText":"Run the production fixture. @external",
        "chatTargets":[{"id":"external","identifierLabel":"external"}],"chatMentionTargets":["external"]}
    report={"enginePid":process.pid,"mode":mode,"noRetry":no_retry,"nativeAllowShortcut":native_allow_shortcut};deadline=time.monotonic()+130
    try:
        send(payload)
        while time.monotonic()<deadline:
            event=inbox.get(timeout=max(.01,deadline-time.monotonic()))
            if event is None:raise RuntimeError("Engine exited before completion")
            if event.get("type")=="interaction" and event.get("interaction",{}).get("status")=="pending":
                request=event["interaction"]
                if "write_file" in json.dumps(request):raise RuntimeError("Plan write unexpectedly requested user approval")
                send({"type":"interaction_response","interactionId":request["id"],"decision":"allow"})
            if event.get("type")=="result":
                report["result"]=event["result"]
                complete=len(children)==2 and all(value.get("status")=="completed" for value in children.values())
                if no_retry or complete:break
        else:raise TimeoutError("Engine challenge fixture timed out")
        send({"type":"close_session","force":True})
    except BaseException as error:report["error"]=repr(error)
    finally:
        process.stdin.close()
        try:process.wait(timeout=12)
        except subprocess.TimeoutExpired:
            report["forcedShutdown"]=True;os.killpg(process.pid,signal.SIGKILL);process.wait(timeout=5)
        reader_thread.join(timeout=3);process.stdout.close();stderr.close()
        server.shutdown();server.server_close();thread.join(timeout=3)
    def read(name):
        path=root/name;return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []
    pids,exits,native,router=[read(name) for name in ("native-pids.jsonl","native-exits.jsonl","native-events.jsonl","router.jsonl")]
    for row in pids:
        try:os.killpg(row["pid"],0)
        except ProcessLookupError:continue
        report["forcedNativeCleanup"]=True;os.killpg(row["pid"],signal.SIGKILL)
    ps=subprocess.check_output(["ps","-axo","pid=,ppid=,pgid=,command="],text=True).splitlines()
    groups={str(process.pid),*(str(row["pid"]) for row in pids)}
    remaining=[row for row in ps if len(row.split(None,3))==4 and row.split(None,3)[2] in groups]
    from engine.subagent_tasks import read_state
    snapshots=[json.loads(path.read_text()) for path in (work/"YAAM-data/chats").glob("*/subagent-scope.json")]
    child_tasks=[(read_state(work,row["childChatId"]) or {}).get("tasks",[]) for row in snapshots]
    checks={"engineSucceeded":report.get("result",{}).get("ok") is True,"twoNativeChildren":len(children)==2 and len(snapshots)==2,
        "childrenResolvedWithoutNativeFailure":len(children)==2 and all(value.get("nativeStatus")=="completed" and value.get("status")=="completed" for value in children.values()),
        "separateCompletedTasks":sorted([[(task["text"],task.get("done")) for task in tasks] for tasks in child_tasks])==[[("CHILD_A",True)],[("CHILD_B",True)]],
        "parentTasksUnchanged":json.loads(parent.read_text())["tasks"]==[{"id":"parent-task","text":"PARENT_ONLY","done":False}],
        "parentAndSiblingReadsDenied":sum(row.get("label") is not None and "authorized context" in str(message.get("content","")) for row in models for message in row["body"].get("messages",[]) if message.get("role")=="tool")>=4,
        "oneNativeProcess":len(pids)==1,"noCapabilitiesInHostOutput":not CHALLENGE_PATTERN.search(json.dumps(events)) and CHALLENGE_FIELD not in json.dumps(events),
        "processesClosed":process.returncode==(1 if no_retry else 0) and bool(exits) and not remaining and not report.get("forcedShutdown") and not report.get("forcedNativeCleanup"),
        "threadsClosed":not reader_thread.is_alive() and not thread.is_alive()}
    if mode in ("yolo","plan") or native_allow_shortcut:
        checks.update(twoCrossCallerRetriesDenied=sum("different native caller" in row.get("error","") for row in router)==2,
            twoReplaysDenied=sum("already used" in row.get("error","") for row in router)==2,
            directRedemptionBeforeValidationDenied=sum("before its caller" in row.get("denied","") for row in router)==2,
            callerConcurrency=len(tokens)==2 and not barrier.broken)
    else:checks["permissionRequestPathPreserved"]=not any(row.get("operation")=="challenge" for row in router)
    if native_allow_shortcut:
        checks["nativeAllowlistSkippedPermissionRequest"]=any(row.get("operation")=="challenge" and "YAAM_task_chat_sys" in row.get("event",{}).get("tool_name","") for row in router) and not any(row.get("operation")=="authorize" and "YAAM_task_chat_sys" in row.get("event",{}).get("tool_name","") for row in router)
        checks["otherSystemToolsKeptPermissionRequest"]=any(row.get("operation")=="authorize" and row.get("result") for row in router)
    if mode=="plan":
        # Read the observed tool results, deduplicating history repeated in
        # subsequent model requests. No permission or routing is mocked here.
        message_results={}
        for row in models:
            for message,used in real_results(row["body"]):
                if used.get("name","").endswith("__send_chat_message"):
                    arguments=json.loads(used.get("arguments") or "{}")
                    if arguments.get("target_id")=="external":
                        content=message.get("content","")
                        text="\n".join(str(part.get("text","")) for part in content if isinstance(part,dict)) if isinstance(content,list) else str(content)
                        message_results[message["tool_call_id"]]={"callId":message["tool_call_id"],"caller":row["label"] or "parent",
                            "tool":used["name"],"targetId":"external","result":text}
        routed_messages=[row for row in router if row.get("event",{}).get("tool_name","").endswith("__send_chat_message")
                         or row.get("tool")=="send_chat_message"]
        observed_modes=[event.get("permission_mode") for event in native if event.get("subtype")=="init"]
        observed_modes += [event["result"]["modes"]["currentModeId"] for event in native
            if isinstance(event.get("result"), dict) and isinstance(event["result"].get("modes"), dict)
            and "currentModeId" in event["result"]["modes"]]
        report["observedNativeModes"]=observed_modes
        report["planExternalMessages"]={"results":list(message_results.values()),"routerCalls":len(routed_messages),
            "deliveries":len(deliveries),"parentExplicitGrant":"external" in payload["chatMentionTargets"],
            "childExplicitGrants":{row["agentId"]:"external" in row.get("scope",{}).get("read_chat_ids",[]) for row in snapshots}}
        checks.update(nativePlanWriteDenied=not forbidden.exists() and any("plan mode" in str(message.get("content","")).lower() for row in models for message in row["body"].get("messages",[]) if message.get("role")=="tool"),
                      modeUnchanged=bool(observed_modes) and all(mode=="plan" for mode in observed_modes),
                      externalMessagesAttemptedByParentAndChildren={row["caller"] for row in message_results.values()}=={"parent","A","B"},
                      externalMessagesExplicitlyGranted=report["planExternalMessages"]["parentExplicitGrant"] and len(snapshots)==2 and all(report["planExternalMessages"]["childExplicitGrants"].values()),
                      externalMessagesNativelyDenied=bool(message_results) and all(('Plan mode is active. The tool "mcp__YAAM_send_chat_message_sys__send_chat_message" cannot be executed because it modifies the system.' if row["caller"]=="parent" and any(event.get("method")=="session/update" for event in native) else 'Tool blocked by plan mode: "mcp__YAAM_send_chat_message_sys__send_chat_message"') in row["result"] for row in message_results.values()),
                      externalMessagesNeverReachedRouter=not routed_messages,
                      noExternalMessageDelivery=not deliveries,
                      noAdditionalSystemApproval=all(event.get("interaction",{}).get("tool")=="agent" for event in events if event.get("type")=="interaction" and event.get("interaction",{}).get("status")=="pending"))
    else:checks["threeAuthorizedMessagesOnly"]=len(deliveries)==3 and all(row["targetId"]=="external" for row in deliveries)
    if no_retry:
        # Before a child exists the parent is the only caller and is never
        # challenged; from the first child on, a call never repeated with its
        # ticket does not run and the turn fails explicitly.
        first_child=next((index for index,row in enumerate(router) if row.get("operation")=="challenge"
                          and (row.get("event") or {}).get("agent_id")),len(router))
        ran=[index for index,row in enumerate(router) if row.get("operation")=="redeem" and row.get("result")]
        checks={"incompleteAuthenticationFailsClosed":report.get("result",{}).get("ok") is False and "not executed" in report.get("result",{}).get("errorKey","") and bool((report.get("result",{}).get("vars") or {}).get("tools")),
            "noChallengedCallRan":not any(row.get("result") for row in router if row.get("operation")=="redeem" and row.get("challenge")),
            "onlyParentCallsBeforeChildrenRan":bool(ran) and all(index<first_child and router[index]["result"]=={"parent":True} for index in ran),
            "childrenFailedWithoutExecution":len(children)==2 and all(value.get("status")=="failed" for value in children.values()),
            "noCapabilitiesInHostOutput":checks["noCapabilitiesInHostOutput"],"processesClosed":checks["processesClosed"],"threadsClosed":checks["threadsClosed"]}
    report.update(checks=checks,passed=all(checks.values()) and not report.get("error"),nativePids=pids,nativeExits=exits,
        children=children,childTasks=child_tasks,deliveries=deliveries,remainingProcessGroup=remaining,engineExitCode=process.returncode)
    (root/"report.json").write_text(json.dumps(report,ensure_ascii=False,indent=2)+"\n")
    print(json.dumps({key:report.get(key) for key in ("passed","mode","checks","error","nativeExits")}))
    return 0 if report["passed"] else 1


if __name__=="__main__":
    parser=argparse.ArgumentParser(description=__doc__);parser.add_argument("--output",type=Path,required=True)
    parser.add_argument("--mode",choices=("yolo","plan","default","auto-edit","auto"),default="yolo")
    parser.add_argument("--worker",action="store_true");parser.add_argument("--no-retry",action="store_true")
    parser.add_argument("--native-allow-shortcut",action="store_true")
    args=parser.parse_args();raise SystemExit(worker(args.output.resolve(),args.native_allow_shortcut) if args.worker else run(args.output.resolve(),args.mode,args.no_retry,args.native_allow_shortcut))
