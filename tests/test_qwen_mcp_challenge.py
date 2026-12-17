"""Production router: real scopes, revocations and challenge state transitions."""
import copy
import json
import shlex
import subprocess
import unittest
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import patch

from engine import native_mcp_routing as routing
from engine.chat_access import revoke
from engine.chat_isolation import access_scope_file, chat_isolation, current_scope
from tests import test_native_mcp_routing as fixtures


class QwenMCPChallengeTests(unittest.TestCase):
    write_chat = fixtures.NativeMCPRoutingTests.write_chat
    event = fixtures.NativeMCPRoutingTests.event

    def setUp(self):
        fixtures.NativeMCPRoutingTests.setUp(self)
        self.router.provider, self.router.qwen_mode = "qwen", "yolo"
        # The fixture's native children exist, so every caller, the parent
        # included, proves itself. The parent-only path is tested separately.
        self.router.close_parent_path()

    def pre(self, caller="first", **values):
        return {**self.event(caller, **values), "hook_event_name":"PreToolUse", "permission_mode":"yolo", "session_id":"parent-session"}

    def mint(self, event=None):
        return self.router.challenge("qwen", event or self.pre())["challenge"]

    def arm(self, token, event=None):
        event = event or self.pre()
        return self.router.challenge("qwen", {**event, "tool_input":{**event["tool_input"],routing.CHALLENGE_FIELD:token}})

    def redeem(self, token, **extra):
        return self.router.redeem(**{"server":fixtures.ISOLATION,"tool":"get_conversation_scope","arguments":{},"challenge":token,**extra})

    def test_inactive_challenges_cannot_be_redeemed_even_with_server_credential(self):
        token = self.mint()
        with self.assertRaisesRegex(ValueError, "before its caller"):
            routing._request(self.router.url, self.router.server_token, "/redeem", {
                "server":fixtures.ISOLATION,"tool":"get_conversation_scope","arguments":{},"challenge":token})
        with self.assertRaises(ValueError):
            routing._request(self.router.url,self.router.server_token,"/challenge",{"provider":"qwen","event":self.pre()})
        self.arm(token)
        with self.assertRaises(ValueError):
            routing._request(self.router.url,self.router.hook_token,"/redeem",{
                "server":fixtures.ISOLATION,"tool":"get_conversation_scope","arguments":{},"challenge":token})
        self.assertEqual(self.redeem(token)["result"]["chatId"],self.children["first"])

    def test_concurrent_parent_and_children_keep_exact_scopes_and_reject_swaps_and_replay(self):
        callers=("first",None,"second")
        tokens={caller:self.mint(self.pre(caller)) for caller in callers}
        for caller,peer in (("first","second"),("second",None),(None,"first")):
            with self.assertRaisesRegex(ValueError,"different native caller"):
                self.arm(tokens[peer],self.pre(caller))
        def execute(caller):
            self.arm(tokens[caller],self.pre(caller))
            return caller,self.redeem(tokens[caller])
        with ThreadPoolExecutor(max_workers=3) as pool:
            outcomes=dict(pool.map(execute,callers))
        self.assertEqual(outcomes[None],{"parent":True})
        for caller in ("first","second"):
            self.assertEqual(outcomes[caller]["result"]["chatId"],self.children[caller])
        for caller in callers:
            with self.assertRaisesRegex(ValueError,"already used"):
                self.arm(tokens[caller],self.pre(caller))
            with self.assertRaises(ValueError):self.redeem(tokens[caller])

    def test_session_arguments_signature_mode_and_old_ticket_domains_are_bound(self):
        token=self.mint()
        for extra in ({"session_id":"other"},{"permission_mode":"plan"},{"hook_event_name":"PermissionRequest"},
                      {"tool_input":{routing.CHALLENGE_FIELD:token,"agent_id":"second"}},
                      {"tool_name":"mcp__YAAM_task_chat_sys__list_tasks"}):
            event={**self.pre(),"tool_input":{routing.CHALLENGE_FIELD:token},**extra}
            with self.assertRaises(ValueError):self.router.challenge("qwen",event)
        for invalid in ("a"*64,token[:-1]+("0" if token[-1]!="0" else "1")):
            with self.assertRaises(ValueError):self.arm(invalid)
        with self.assertRaisesRegex(ValueError,"PermissionRequest ticket"):
            self.router.challenge("qwen",{**self.pre(),"tool_input":{routing.TICKET_FIELD:"a"*64}})
        permission={**self.pre(),"hook_event_name":"PermissionRequest","tool_input":{routing.CHALLENGE_FIELD:token}}
        self.assertEqual(self.router.authorize("qwen",permission)["arguments"],permission["tool_input"])
        with self.assertRaisesRegex(ValueError,"before its caller"):self.redeem(token)
        self.arm(token)
        with self.assertRaises(ValueError):self.redeem(token,ticket="a"*64)
        with self.assertRaisesRegex(ValueError,"different exact"):
            self.redeem(token,tool="read_authorized_file")
        self.assertIn("result",self.redeem(token))

    def test_file_grants_are_rechecked_at_mint_validate_and_redeem(self):
        event=self.pre(tool="read_authorized_file",arguments={"path":str(self.file)})
        token=self.mint(event)
        self.arm(token,event)
        revoke(self.root,self.children["first"],path=str(self.file))
        for operation in (lambda:self.mint(event),lambda:self.arm(token,event),
                          lambda:self.redeem(token,tool="read_authorized_file",arguments=event["tool_input"])):
            with self.assertRaisesRegex(ValueError,"authorized context"):operation()

    def test_archival_and_checkpoint_locks_revoke_challenges(self):
        token=self.mint();self.arm(token)
        self.router.scope["native_context_locked_ids"]=["first"]
        for operation in (lambda:self.mint(),lambda:self.arm(token),lambda:self.redeem(token)):
            with self.assertRaisesRegex(ValueError,"checkpoints"):operation()
        self.router.scope.pop("native_context_locked_ids")
        token=self.mint();self.arm(token)
        self.write_chat(self.children["first"],archived=True,messages=[])
        for operation in (lambda:self.mint(),lambda:self.arm(token),lambda:self.redeem(token)):
            with self.assertRaises(ValueError):operation()

    def test_message_grants_revoked_between_hook_and_redeem_never_deliver(self):
        from engine.subagent_scope import delegate_subagent_access
        self.write_chat("external",messages=[])
        parent=copy.deepcopy(self.scope)
        for scope in (parent,parent["derived_scope"]):scope["read_chat_ids"].append("external")
        delegate_subagent_access(parent,self.children["first"],chat_ids=["external"])
        event=self.pre(tool="send_chat_message",server="YAAM_chat_messages",arguments={"target_id":"external","content":"Authorized fixture"})
        token=self.mint(event);self.arm(token,event)
        revoke(self.root,self.children["first"],chat="external")
        with patch("engine.chat_message_mcp.send_message") as delivery:
            for operation in (lambda:self.mint(event),lambda:self.arm(token,event),
                              lambda:self.redeem(token,server="YAAM_chat_messages",tool="send_chat_message",arguments=event["tool_input"])):
                with self.assertRaisesRegex(ValueError,"explicit @"):operation()
            delivery.assert_not_called()

    def test_simultaneous_redemptions_execute_only_once(self):
        token=self.mint();self.arm(token)
        def redeem(_):
            try:return self.redeem(token)
            except ValueError:return None
        with ThreadPoolExecutor(max_workers=8) as pool:results=list(pool.map(redeem,range(8)))
        self.assertEqual(sum(value is not None for value in results),1)

    def test_parent_session_reset_revokes_pending_challenge(self):
        self.router.launch_state={"scope":self.scope,"native_parent_agent_id":"parent-session"}
        token=self.mint();self.arm(token)
        self.router.launch_state["native_parent_agent_id"]="new-session"
        with self.assertRaisesRegex(ValueError,"parent session changed"):self.redeem(token)

    def test_expiry_and_pending_limit_apply_to_both_ticket_domains(self):
        token=self.mint()
        with patch("engine.native_mcp_routing.time.monotonic",return_value=1e20):
            with self.assertRaisesRegex(ValueError,"expired"):self.arm(token)
            with self.assertRaisesRegex(ValueError,"expired"):self.redeem(token)
        with patch("engine.native_mcp_routing.MAX_PENDING",1):
            with self.assertRaisesRegex(ValueError,"Too many pending"):self.mint()

    def test_expired_capability_pruning_preserves_unfulfilled_native_terminal_obligation(self):
        context=routing._QWEN_ROUTER.set(self.router)
        self.addCleanup(lambda:routing._QWEN_ROUTER.reset(context))
        token=self.mint()
        with patch("engine.native_mcp_routing.time.monotonic",return_value=1e20):
            self.mint(self.pre("second"))
        self.assertNotIn(token,self.router.challenges)
        self.assertIn(token,self.router.challenge_obligations)
        terminal={"type":"system","subtype":"task_notification","session_id":"parent-session",
                  "data":{"task_id":"first","status":"completed"}}
        self.assertEqual(routing.qwen_auth_terminal(terminal)["data"]["status"],"failed")
        self.assertNotIn(token,self.router.challenge_obligations)

    def test_native_permission_shortcut_fallback_preserves_retry_across_permission_request(self):
        for configured,actual in (("default","default"),("default","auto-edit"),("auto","auto"),("plan","plan")):
            with self.subTest(configured=configured,actual=actual):
                self.router.qwen_mode=configured
                event={**self.pre(),"permission_mode":actual}
                scope={**self.scope,routing.HOOK_FIELD:self.router.hook_config()}
                denial=routing.rewrite_from_hook(scope,"qwen",event)["hookSpecificOutput"]
                token=routing.CHALLENGE_PATTERN.search(denial["permissionDecisionReason"])[0]
                retry={**event,"tool_input":{routing.CHALLENGE_FIELD:token}}
                # Native approval on the retry must neither arm nor discard it.
                permission={**retry,"hook_event_name":"PermissionRequest"}
                self.assertEqual(self.router.authorize("qwen",permission)["arguments"],retry["tool_input"])
                with self.assertRaises(ValueError):self.redeem(token)
                for bad in ({**permission,"agent_id":"second"},{**permission,"tool_input":{routing.CHALLENGE_FIELD:token,"extra":1}}):
                    with self.assertRaises(ValueError):self.router.authorize("qwen",bad)
                self.assertEqual(routing.rewrite_from_hook(scope,"qwen",retry),{"hookSpecificOutput":{"hookEventName":"PreToolUse"}})
                self.assertEqual(self.redeem(token)["result"]["chatId"],self.children["first"])

    def test_real_pretool_subprocess_round_trip_and_schema_guard(self):
        import asyncio,os
        from mcp.server import MCPServer
        from engine.file_access_hook import command
        with chat_isolation(self.scope),routing.qwen_mcp_mode("yolo"),routing.routing_scope(current_scope(),"qwen") as router:
            router.close_parent_path()
            event=self.pre(None)
            event["tool_name"]="mcp__YAAM_task_chat_sys__echo"
            event["tool_input"]={"value":"hello"}
            def run(value):
                reply=subprocess.run(shlex.split(command("qwen",access_scope_file())),input=json.dumps(value),
                    cwd=self.root,text=True,capture_output=True,timeout=15)
                return json.loads(reply.stdout)["hookSpecificOutput"]
            denial=run(event)
            self.assertEqual(denial["permissionDecision"],"deny")
            token=routing.CHALLENGE_PATTERN.search(denial["permissionDecisionReason"])[0]
            args={**event["tool_input"],routing.CHALLENGE_FIELD:token}
            self.assertEqual(run({**event,"tool_input":args}),{"hookEventName":"PreToolUse"})
            with patch.dict(os.environ,router.env()):
                server=MCPServer("YAAM_task_chat_sys")
                @server.tool()
                def echo(value:str)->dict:return {"value":value}
                routing.guard_server(server)
                # The retry field is listed, optional, so a model can send it.
                schema=asyncio.run(server.list_tools())[0].input_schema
                self.assertEqual(schema["properties"][routing.CHALLENGE_FIELD]["type"],"string")
                self.assertEqual(schema["required"],["value"])
                result=asyncio.run(server.call_tool("echo",args))
                self.assertFalse(result.is_error)
                self.assertIn("hello",str(result))
                self.assertNotIn(token,str(result))

    def test_fallback_retry_survives_real_permission_hook_without_early_activation(self):
        from engine.file_access_hook import command
        with chat_isolation(self.scope),routing.qwen_mcp_mode("default"),routing.routing_scope(current_scope(),"qwen") as router:
            event={**self.pre(),"permission_mode":"auto-edit"}
            def hook(cmd,value):
                reply=subprocess.run(shlex.split(cmd),input=json.dumps(value),cwd=self.root,text=True,capture_output=True,timeout=15)
                self.assertEqual(reply.returncode,0,reply.stderr)
                return json.loads(reply.stdout)["hookSpecificOutput"]
            pre=command("qwen",access_scope_file())
            denial=hook(pre,event)
            token=routing.CHALLENGE_PATTERN.search(denial["permissionDecisionReason"])[0]
            arguments={routing.CHALLENGE_FIELD:token}
            permission=routing.qwen_permission_settings(access_scope_file())["hook"][0]["hooks"][0]["command"]
            response=hook(permission,{**event,"hook_event_name":"PermissionRequest","tool_input":arguments})
            self.assertEqual(response["decision"],{"behavior":"allow","updatedInput":arguments})
            with self.assertRaisesRegex(ValueError,"before its caller"):
                router.redeem(fixtures.ISOLATION,"get_conversation_scope",{},challenge=token)
            self.assertEqual(hook(pre,{**event,"tool_input":arguments}),{"hookEventName":"PreToolUse"})
            self.assertEqual(router.redeem(fixtures.ISOLATION,"get_conversation_scope",{},challenge=token)["result"]["chatId"],self.children["first"])

    def test_successful_retry_preserves_terminal_but_refused_retry_fails_without_execution(self):
        context=routing._QWEN_ROUTER.set(self.router)
        self.addCleanup(lambda:routing._QWEN_ROUTER.reset(context))
        token=self.mint();self.arm(token);self.redeem(token)
        event={"type":"system","subtype":"task_notification","session_id":"parent-session",
               "data":{"task_id":"first","status":"completed"}}
        self.assertEqual(routing.qwen_auth_terminal(event),event)
        self.mint()
        failed=routing.qwen_auth_terminal(event)
        self.assertEqual(failed["data"]["status"],"failed")
        self.assertIn("not executed",failed["data"]["error"])
        token=self.mint(self.pre(None))
        result=routing.qwen_auth_terminal({"type":"result","session_id":"parent-session","is_error":False})
        self.assertTrue(result["is_error"])
        with self.assertRaises(ValueError):self.arm(token,self.pre(None))

    def terminal(self):
        context=routing._QWEN_ROUTER.set(self.router)
        self.addCleanup(lambda:routing._QWEN_ROUTER.reset(context))
        return {"type":"result","session_id":"parent-session","is_error":False}

    def test_repeated_challenge_of_one_operation_is_settled_by_its_executed_retry(self):
        # The model first repeated the call without its ticket, then retried
        # with the latest one: the operation ran, the turn is not a failure.
        result=self.terminal()
        first=self.mint(self.pre(None));second=self.mint(self.pre(None))
        self.assertNotEqual(first,second)
        self.arm(second,self.pre(None));self.assertEqual(self.redeem(second),{"parent":True})
        self.assertEqual(self.router.challenge_obligations,{})
        with self.assertRaisesRegex(ValueError,"already used"):self.arm(first,self.pre(None))
        self.assertEqual(routing.qwen_auth_terminal(result),result)
        child={"type":"system","subtype":"task_notification","session_id":"parent-session","data":{"task_id":"first","status":"completed"}}
        first=self.mint();second=self.mint();self.arm(first);self.redeem(first)
        with self.assertRaisesRegex(ValueError,"already used"):self.arm(second)
        self.assertEqual(routing.qwen_auth_terminal(child),child)

    def test_expired_denial_of_the_same_operation_is_settled_by_a_later_retry(self):
        result=self.terminal()
        expired=self.mint(self.pre(None))
        later=routing.time.monotonic()+routing.TICKET_TTL+1
        with patch("engine.native_mcp_routing.time.monotonic",return_value=later):
            token=self.mint(self.pre(None))
            self.assertNotIn(expired,self.router.challenges)
            self.assertIn(expired,self.router.challenge_obligations)
            self.arm(token,self.pre(None));self.redeem(token)
        self.assertEqual(routing.qwen_auth_terminal(result),result)

    def test_validated_duplicate_still_runs_and_other_operations_stay_unfinished(self):
        result=self.terminal()
        first=self.mint(self.pre(None));second=self.mint(self.pre(None))
        self.arm(first,self.pre(None));self.arm(second,self.pre(None))
        self.redeem(first);self.assertEqual(self.redeem(second),{"parent":True})
        self.mint(self.pre(None,tool="read_authorized_file",arguments={"path":str(self.file)}))
        self.mint(self.pre(None,tool="list_tasks",server=fixtures.TASKS))
        token=self.mint(self.pre(None));self.arm(token,self.pre(None));self.redeem(token)
        failed=routing.qwen_auth_terminal(result)
        self.assertTrue(failed["is_error"])
        self.assertEqual(failed[routing.UNEXECUTED_FIELD],["read_authorized_file","list_tasks"])
        self.assertEqual(failed["error"]["message"],"Calls not executed: read_authorized_file, list_tasks. "
                         "The model did not repeat them with the authentication YAAM requires.")
        self.assertEqual(routing.unexecuted_error(["list_tasks"]),{"key":routing.UNEXECUTED_KEYS[0],"vars":{"tools":"list_tasks"}})

    def test_challenge_names_the_listed_optional_retry_argument(self):
        scope={**self.scope,routing.HOOK_FIELD:self.router.hook_config()}
        reason=routing.rewrite_from_hook(scope,"qwen",self.pre())["hookSpecificOutput"]["permissionDecisionReason"]
        self.assertTrue(reason.startswith(routing.CHALLENGE_MARKER))
        self.assertIn("This first call was not executed.",reason)
        self.assertIn("adding the argument "+routing.CHALLENGE_FIELD,reason)
        self.assertIn("every YAAM tool accepts this optional argument",reason)
        self.assertNotIn(routing.CHALLENGE_FIELD,routing.qwen_public_auth_content(reason))
        self.assertEqual(self.router.env()[routing.CHALLENGE_SCHEMA_ENV],"1")

    def open_parent_path(self):
        # A launch whose hooks, stream and spawn tool have shown no child yet.
        self.router.children_observed=False

    def redeem_parent(self,tool="get_conversation_scope",arguments=None,server=fixtures.ISOLATION):
        return self.router.redeem(server,tool,arguments or {})

    def test_parent_runs_without_challenge_until_a_child_is_observed(self):
        self.open_parent_path()
        self.assertEqual(self.router.challenge("qwen",self.pre(None)),{"parent":True})
        self.assertEqual(self.router.challenge_obligations,{})
        self.assertEqual(self.redeem_parent(),{"parent":True})
        # The pass is single-use and bound to the exact operation.
        with self.assertRaisesRegex(ValueError,"required"):self.redeem_parent()
        self.router.challenge("qwen",self.pre(None))
        with self.assertRaisesRegex(ValueError,"required"):
            self.redeem_parent("list_tasks",server=fixtures.TASKS)
        # A child's hook closes the path and revokes passes not yet redeemed.
        self.assertIn("challenge",self.router.challenge("qwen",self.pre("first")))
        self.assertTrue(self.router.children_observed)
        with self.assertRaisesRegex(ValueError,"required"):self.redeem_parent()
        self.assertIn("challenge",self.router.challenge("qwen",self.pre(None)))
        # A result without the authentication retry is still an explicit failure.
        result=routing.qwen_auth_terminal(self.terminal())
        self.assertTrue(result["is_error"])

    def test_children_are_always_challenged_and_their_failures_close_the_path(self):
        self.open_parent_path()
        self.assertIn("challenge",self.router.challenge("qwen",self.pre("second")))
        self.open_parent_path()
        with self.assertRaises(ValueError):
            self.router.challenge("qwen",self.pre("unknown"))
        self.assertTrue(self.router.children_observed)
        for fields in ({"agentId":"first"},{"subagent_id":"first"}):
            self.open_parent_path()
            event={key:value for key,value in self.pre(None).items()}
            event.update(fields)
            self.assertIn("challenge",self.router.challenge("qwen",event))
        for own in ("/root",):
            self.open_parent_path()
            self.assertEqual(self.router.challenge("qwen",self.pre(own)),{"parent":True})

    def test_spawn_and_message_hooks_close_the_path_before_a_child_starts(self):
        from engine.file_access_hook import command
        with chat_isolation(self.scope),routing.qwen_mcp_mode("yolo"),routing.routing_scope(current_scope(),"qwen") as router:
            def run(value):
                reply=subprocess.run(shlex.split(command("qwen",access_scope_file())),input=json.dumps(value),
                    cwd=self.root,text=True,capture_output=True,timeout=15)
                self.assertEqual(reply.returncode,0,reply.stderr)
                return json.loads(reply.stdout or "{}").get("hookSpecificOutput",{})
            self.assertNotIn("permissionDecision",run(self.pre(None)))
            self.assertEqual(len(router.parent_passes),1)
            spawn={"tool_name":"agent","tool_input":{"description":"Specific bounded objective","prompt":"Work."},
                   "hook_event_name":"PreToolUse","permission_mode":"yolo","session_id":"parent-session","cwd":str(self.root)}
            run(spawn)
            self.assertTrue(router.children_observed)
            self.assertEqual(router.parent_passes,{})
            self.assertEqual(run(self.pre(None))["permissionDecision"],"deny")
            router.children_observed=False
            run({**spawn,"tool_name":"send_message","tool_input":{"task_id":"first","message":"Continue."}})
            self.assertTrue(router.children_observed)

    def test_stream_events_of_a_child_close_the_path(self):
        context=routing._QWEN_ROUTER.set(self.router)
        self.addCleanup(lambda:routing._QWEN_ROUTER.reset(context))
        for event in ({"type":"system","subtype":"task_started","data":{"task_id":"t","subagent_type":"general-purpose"}},
                      {"type":"assistant","parent_tool_use_id":"call-1","message":{"content":[]}}):
            self.open_parent_path()
            routing.qwen_auth_terminal(event)
            self.assertTrue(self.router.children_observed)
        self.open_parent_path()
        routing.qwen_auth_terminal({"type":"system","subtype":"task_started","data":{"task_id":"monitor"}})
        self.assertFalse(self.router.children_observed)

    def test_parent_pass_rechecks_grants_and_session_at_redemption(self):
        from engine.live_scope import LiveScopeBridge
        self.open_parent_path()
        # A chat launch reads the parent's current grants through its bridge.
        self.router.live=LiveScopeBridge(self.scope,start_server=False)
        arguments={"path":str(self.file)}
        event=self.pre(None,tool="read_authorized_file",arguments=arguments)
        self.assertEqual(self.router.challenge("qwen",event),{"parent":True})
        self.assertEqual(self.redeem_parent("read_authorized_file",arguments),{"parent":True})
        self.router.challenge("qwen",event)
        revoke(self.root,"parent",path=str(self.file))
        with self.assertRaisesRegex(ValueError,"authorized context"):
            self.redeem_parent("read_authorized_file",arguments)
        self.router.launch_state={"scope":self.scope,"native_parent_agent_id":"parent-session"}
        self.router.challenge("qwen",self.pre(None))
        self.router.launch_state["native_parent_agent_id"]="new-session"
        with self.assertRaisesRegex(ValueError,"parent session changed"):self.redeem_parent()

    def test_an_empty_listed_retry_field_is_no_ticket(self):
        self.open_parent_path()
        event=self.pre(None)
        event["tool_input"]={routing.CHALLENGE_FIELD:""}
        self.assertEqual(self.router.challenge("qwen",event),{"parent":True})
        self.assertEqual(self.redeem_parent(),{"parent":True})
        self.router.close_parent_path()
        token=self.router.challenge("qwen",{**self.pre(),"tool_input":{routing.CHALLENGE_FIELD:" "}})["challenge"]
        self.arm(token)
        self.assertEqual(self.redeem(token)["result"]["chatId"],self.children["first"])
        permission={**self.pre(),"hook_event_name":"PermissionRequest","tool_input":{routing.CHALLENGE_FIELD:""}}
        self.assertEqual(set(self.router.authorize("qwen",permission)["arguments"]),{routing.TICKET_FIELD})

    def test_guard_redeems_a_parent_pass_and_lists_the_field_only_for_qwen_challenges(self):
        import asyncio,os
        from mcp.server import MCPServer
        with chat_isolation(self.scope),routing.qwen_mcp_mode("yolo"),routing.routing_scope(current_scope(),"qwen") as router:
            event=self.pre(None)
            event["tool_name"]="mcp__YAAM_task_chat_sys__echo"
            event["tool_input"]={"value":"hello",routing.CHALLENGE_FIELD:""}
            self.assertEqual(router.challenge("qwen",event),{"parent":True})
            def guarded(environment):
                with patch.dict(os.environ,environment):
                    server=MCPServer("YAAM_task_chat_sys")
                    @server.tool()
                    def echo(value:str)->dict:return {"value":value}
                    return routing.guard_server(server)
            server=guarded(router.env())
            result=asyncio.run(server.call_tool("echo",{"value":"hello",routing.CHALLENGE_FIELD:""}))
            self.assertFalse(result.is_error,str(result))
            self.assertIn("hello",str(result))
            again=asyncio.run(server.call_tool("echo",{"value":"hello"}))
            self.assertTrue(again.is_error)
            other={key:value for key,value in router.env().items() if key!=routing.CHALLENGE_SCHEMA_ENV}
            schema=asyncio.run(guarded(other).list_tools())[0].input_schema
            self.assertNotIn(routing.CHALLENGE_FIELD,schema["properties"])
        openai=fixtures.NativeMCPRouter(self.scope,"openai")
        self.addCleanup(openai.close)
        self.assertNotIn(routing.CHALLENGE_SCHEMA_ENV,openai.env())
        with self.assertRaisesRegex(ValueError,"required"):
            openai.redeem(fixtures.ISOLATION,"get_conversation_scope",{},None)

    def test_existing_native_failure_and_other_session_are_not_suppressed(self):
        context=routing._QWEN_ROUTER.set(self.router)
        self.addCleanup(lambda:routing._QWEN_ROUTER.reset(context))
        self.mint(self.pre(None))
        event={"type":"result","session_id":"other","is_error":False}
        self.assertEqual(routing.qwen_auth_terminal(event),event)
        event={"type":"result","session_id":"parent-session","is_error":True,"error":"Real native error"}
        self.assertEqual(routing.qwen_auth_terminal(event),event)


if __name__=="__main__":unittest.main()
