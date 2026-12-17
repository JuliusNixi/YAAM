import contextlib
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from engine import runtime
from engine.antigravity import (
    apply_antigravity_event, catalog, connection_status, feed_context,
    isolated_environment, list_commands, run_antigravity_interactive,
    usage,
)
from engine.context import ContextTracker
from engine.permission_rpc import JSONLineProcess
from engine.stream import Transcript
from engine.subagents import bind_hub


PEER = r'''
import json,os,sys
turn=0
def emit(event): print(json.dumps(event),flush=True)
emit({'event':'init','conversation_id':'agy-session','init':{'model':'fixture-low'}})
for line in sys.stdin:
 e=json.loads(line)
 assert e['event']=='user'
 turn+=1
 content=e['message']['content']
 assert isinstance(content,str)
 if turn>1: assert content=='follow-up only'
 p=os.environ.get('YAAM_ANTIGRAVITY_CONTEXT_FILE')
 if p:
  with open(p,'w') as f: json.dump({'conversation_id':'agy-session','context_window':{'context_window_size':1048576}},f)
 answer='answer-%d pid=%d'%(turn,os.getpid())
 emit({'event':'step_update','step_update':{'conversation_id':'agy-session','step_index':turn,'step_type':'agent_response','state':'ACTIVE','text_delta':answer}})
 emit({'event':'step_update','step_update':{'conversation_id':'agy-session','step_index':turn,'step_type':'agent_response','state':'DONE','usage':{'input_tokens':20,'cache_read_tokens':0,'output_tokens':5}}})
 emit({'event':'result','result':{'conversation_id':'agy-session','status':'SUCCESS','response':answer,'usage':{'input_tokens':999999,'output_tokens':99999}}})
'''


class Session:
    def __init__(self, active=False):
        self.results=[];self.accepted=[];self.rejected=[];self.active=active;self.sent=False
    def poll_followup(self):
        if self.active and not self.sent:
            self.sent=True
            return {'message':'follow-up only','requestId':'active'}
        return None
    def reject_followup(self,item,error): self.rejected.append((item,error))
    def activate_followup(self,item,active=False): self.activated=(item,active)
    def accepted_followup(self,item): self.accepted.append(item)
    def complete_turn(self,result): self.results.append(result)
    def wait_followup(self,timeout=5,on_idle=None):
        if on_idle: on_idle()
        return {'message':'follow-up only','requestId':'next'} if len(self.results)==1 else None


class AntigravityTests(unittest.TestCase):
    def setUp(self): runtime.reset()
    def tearDown(self): runtime.reset()

    def test_catalog_dynamic_ids_and_nonconflicting_efforts(self):
        values=[subprocess.CompletedProcess([],0,'gemini-test-low\tGemini Low\nclaude-test\tClaude Test\ngemini-test-xhigh\tGemini XHigh\n',''),
                subprocess.CompletedProcess([],0,json.dumps({'command':{'data':{'id':'claude-test'}}}),'')]
        with patch('engine.antigravity._probe',side_effect=values): out=catalog()
        self.assertEqual(out['defaultModel'],'claude-test')
        self.assertEqual(out['models'][0]['efforts'],['low'])
        self.assertEqual(out['models'][1]['efforts'],['default'])
        self.assertEqual(out['models'][2]['efforts'],['xhigh'])

    def test_connection_requires_successful_cli_response(self):
        with patch('engine.providers.resolve_binary',return_value='/agy'):
            with patch('engine.antigravity._probe',return_value=subprocess.CompletedProcess([],1,'','Authentication required')):
                self.assertFalse(connection_status()['ok'])
            with patch('engine.antigravity._probe',return_value=subprocess.CompletedProcess([],0,'model\tLabel\n','')):
                self.assertTrue(connection_status()['ok'])

    def test_auto_fallback_is_disabled_in_catalog_and_refused_at_launch(self):
        warning = "warning: --mode auto is not available for this account; continuing in the default mode."
        model = subprocess.CompletedProcess([], 0, '{"command":{"name":"model","data":{"id":"fixture"}}}', warning)
        with patch("engine.antigravity._probe", side_effect=[subprocess.CompletedProcess([], 0, "fixture\tFixture", ""), model]):
            self.assertFalse(catalog()["autoModeAvailable"])
        with patch("engine.providers.resolve_binary", return_value="agy"), patch("engine.antigravity._auto_mode_report", return_value=model):
            with self.assertRaisesRegex(Exception, "not available for this account"):
                run_antigravity_interactive("fixture", "", "Hello", ".", permission_mode="antigravity:request-review:off:auto")

    def test_slash_catalog_uses_live_schema_and_platform_envelope(self):
        data={'command':{'data':{'commands':[{'name':'usage','aliases':['quota'],'description':'Quota report'}]}}}
        proc=subprocess.CompletedProcess([],0,json.dumps(data),'')
        with patch('engine.antigravity._probe',return_value=proc): out=list_commands()
        self.assertTrue(out['ok']);self.assertEqual(out['commands'][0]['name'],'/usage')
        self.assertEqual(out['commands'][0]['aliases'],['/quota'])

    def test_usage_uses_remaining_native_quota(self):
        data={'command':{'data':{'groups':[{'name':'Gemini','buckets':[{'id':'gemini-5h','name':'Five hours','remaining_fraction':.75,'reset_time':'2026-09-21T00:00:00Z'}]}]}}}
        with patch('engine.antigravity._probe',return_value=subprocess.CompletedProcess([],0,json.dumps(data),'')):
            result=usage()
        self.assertEqual(result['bars'][0]['percent'],25)
        # The group is its own field; a window the CLI does not label keeps its name.
        self.assertEqual((result['bars'][0]['group'],result['bars'][0]['kind'],result['bars'][0]['label']),('Gemini','window','Five hours'))
        with patch('engine.antigravity._probe',return_value=None):self.assertTrue(usage()['unavailable'])

    def test_scoped_home_is_inside_the_chat_runtime_with_the_users_keychain(self):
        import shutil
        from engine.chat_isolation import chat_isolation, prepare_provider_launch, provider_runtime_directory
        root = Path(tempfile.mkdtemp(prefix="YAAM-agy-home-")).resolve()
        self.addCleanup(lambda: shutil.rmtree(root, ignore_errors=True))
        homes = root / "homes"
        for name in ("codex", "grok", "claude", "Library/Keychains"):
            (homes / name).mkdir(parents=True, exist_ok=True)
        scope = {"root": str(root), "chat_id": "own", "read_paths": [],
                 "write_dirs": [str(root / "YAAM-data/chats/own" / name) for name in ("output", "tmp", "media")]}
        environment = {"HOME": str(homes), "CODEX_HOME": str(homes / "codex"),
                       "GROK_HOME": str(homes / "grok"), "CLAUDE_CONFIG_DIR": str(homes / "claude")}
        with patch.dict(os.environ, environment), chat_isolation(scope):
            with isolated_environment() as env:
                home = Path(env["HOME"])
                runtime = provider_runtime_directory()
                self.assertEqual(home.parent, Path(runtime).resolve())
                self.assertTrue(home.name.startswith("provider-antigravity-"))
                self.assertTrue((home / ".gemini/antigravity-cli/settings.json").is_file())
                # The CLI keeps its login in the user's keychain, updated in place.
                keychains = home / "Library/Keychains"
                self.assertTrue(keychains.is_symlink())
                self.assertEqual(keychains.resolve(), (homes / "Library/Keychains").resolve())
                argv, _launch_env = prepare_provider_launch(["agy"], env)
                self.assertEqual(argv, ["agy"], "the CLI starts as is, under its own permission mode")
                hooks = json.loads((home / ".gemini/config/hooks.json").read_text())
                [group] = hooks["YAAM-file-access"]["PreToolUse"]
                self.assertEqual(group["matcher"], "*")
                self.assertIn("--provider antigravity", group["hooks"][0]["command"])
                self.assertIn("YAAM-lifecycle", hooks)
            self.assertFalse(home.exists())

    def test_unscoped_probe_keeps_the_shared_keychain_link(self):
        with tempfile.TemporaryDirectory() as home:
            (Path(home) / "Library/Keychains").mkdir(parents=True)
            with patch.dict(os.environ, {"HOME": home, "YAAM_SECURITY_BIN": str(Path(home) / "no-security")}):
                with isolated_environment() as env:
                    link = Path(env["HOME"]) / "Library/Keychains"
                    self.assertTrue(link.is_symlink())
                    self.assertEqual(link.resolve(), (Path(home) / "Library/Keychains").resolve())

    def test_private_home_mcp_settings_and_cleanup(self):
        with tempfile.TemporaryDirectory() as root:
            source=Path(root)/'mcps.json';source.write_text(json.dumps({'mcpServers':{'test':{'command':'/python'}}}))
            with isolated_environment({'YAAM_MCP_CONFIG_FILE':str(source)},'strict') as env:
                home=Path(env['HOME'])
                self.assertTrue(home.name.startswith('provider-antigravity-'))
                self.assertEqual(json.loads((home/'.gemini/config/mcp_config.json').read_text())['mcpServers']['test']['command'],'/python')
                settings=json.loads((home/'.gemini/antigravity-cli/settings.json').read_text())
                self.assertEqual(settings['toolPermission'],'strict')
                self.assertNotIn('conversations',[p.name for p in (home/'.gemini/antigravity-cli').iterdir()])
            self.assertFalse(home.exists());self.assertTrue(source.exists())

    def test_system_mcp_servers_are_preauthorized_in_headless_review_modes(self):
        """The *_sys servers must run even when the headless CLI cannot prompt.

        In request-review the CLI auto-denies any tool it cannot ask about, which
        would kill the turn on YAAM's own bookkeeping. Only the *_sys servers are
        pre-authorized; a server the user selected keeps the mode's review.
        """
        config = {"mcpServers": {
            "YAAM_conversation_isolation_sys": {"command": "/py"},
            "YAAM_subagent_name_sys": {"command": "/py"},
            "YAAM_task_chat_sys": {"command": "/py"},
            "YAAM_manage_chat_sys": {"command": "/py"},
            "YAAM_chat": {"command": "/py"},
            "YAAM_whiteboard": {"command": "/py"},
        }}
        for mode in ("request-review", "proceed-in-sandbox", "always-proceed", "plan"):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as root:
                source = Path(root) / "mcps.json"
                source.write_text(json.dumps(config))
                with isolated_environment({"YAAM_MCP_CONFIG_FILE": str(source)}, mode) as env:
                    settings = json.loads((Path(env["HOME"]) / ".gemini/antigravity-cli/settings.json").read_text())
                allow = settings.get("permissions", {}).get("allow", [])
                self.assertCountEqual(allow, [
                    "mcp(YAAM_conversation_isolation_sys/*)", "mcp(YAAM_subagent_name_sys/*)",
                    "mcp(YAAM_task_chat_sys/*)", "mcp(YAAM_manage_chat_sys/*)"])
                self.assertNotIn("mcp(YAAM_chat/*)", allow)
                self.assertNotIn("mcp(YAAM_whiteboard/*)", allow)

    def test_text_only_denies_tools_without_system_allowlist(self):
        with tempfile.TemporaryDirectory() as root:
            source = Path(root) / "mcps.json"
            source.write_text(json.dumps({"mcpServers": {"YAAM_task_chat_sys": {"command": "/py"}}}))
            with isolated_environment({"YAAM_MCP_CONFIG_FILE": str(source)}, "request-review", True) as env:
                settings = json.loads((Path(env["HOME"]) / ".gemini/antigravity-cli/settings.json").read_text())
            self.assertIn("mcp(*)", settings["permissions"]["deny"])
            self.assertNotIn("allow", settings["permissions"])

    def test_proceed_in_sandbox_keeps_the_clis_own_terminal_sandbox(self):
        """No YAAM sandbox around the CLI: its terminal sandbox applies as selected."""
        with tempfile.TemporaryDirectory() as root:
            source = Path(root) / "mcps.json"
            source.write_text(json.dumps({"mcpServers": {"YAAM_task_chat_sys": {"command": "/py"}}}))
            with isolated_environment({"YAAM_MCP_CONFIG_FILE": str(source)}, "proceed-in-sandbox", False) as env:
                settings = json.loads((Path(env["HOME"]) / ".gemini/antigravity-cli/settings.json").read_text())
            self.assertEqual(settings["toolPermission"], "proceed-in-sandbox")
            self.assertNotIn("enableTerminalSandbox", settings)
            self.assertEqual(settings["permissions"]["allow"], ["mcp(YAAM_task_chat_sys/*)"])

    def test_last_request_usage_ignores_cumulative_and_checkpoint_and_child(self):
        tracker=ContextTracker('antigravity','fixture')
        feed_context(tracker,{'event':'init','conversation_id':'root','init':{'context_window_size':1000}})
        def event(sid,typ,used):
            return {'event':'step_update','step_update':{'conversation_id':sid,'step_type':typ,'usage':{'input_tokens':used,'cache_read_tokens':0,'output_tokens':5}}}
        feed_context(tracker,event('root','agent_response',20))
        feed_context(tracker,event('root','checkpoint',1))
        feed_context(tracker,event('child','agent_response',500))
        feed_context(tracker,{'event':'result','result':{'usage':{'input_tokens':99999}}})
        self.assertEqual(tracker.snapshot()['used'],25)
        self.assertEqual(tracker.snapshot()['total'],1000)
        self.assertFalse(tracker.snapshot()['totalEstimated'])

    def test_initial_statusline_zero_does_not_reset_valid_usage(self):
        from engine.antigravity import _read_context
        with tempfile.TemporaryDirectory() as directory:
            p=Path(directory)/'context.json';p.write_text(json.dumps({'context_window':{'context_window_size':1048576,'used_percentage':0,'current_usage':None}}))
            tracker=ContextTracker('antigravity');tracker.observe_usage({'total_tokens':450})
            _read_context(p,tracker,{})
            self.assertEqual(tracker.used,450);self.assertEqual(tracker.total,1048576)

    def test_ambiguous_cached_step_waits_for_native_current_usage(self):
        from engine.antigravity import _read_context
        tracker=ContextTracker('antigravity');tracker.observe_usage({'total_tokens':100})
        event={'event':'step_update','step_update':{'step_type':'agent_response','usage':{'input_tokens':20,'cache_read_tokens':900,'output_tokens':5}}}
        feed_context(tracker,event)
        self.assertEqual(tracker.used,100)
        with tempfile.TemporaryDirectory() as d:
            p=Path(d)/'context.json';p.write_text(json.dumps({'context_window':{'context_window_size':1000,'current_usage':{'input_tokens':20,'cache_read_input_tokens':900,'output_tokens':5}}}))
            _read_context(p,tracker,{})
            self.assertEqual(tracker.used,925)
        fresh=ContextTracker('antigravity');feed_context(fresh,event)
        self.assertFalse(fresh.used_known)

    def test_cached_request_does_not_accept_stale_statusline(self):
        from engine.antigravity import _read_context
        tracker=ContextTracker('antigravity');tracker.observe_usage({'total_tokens':4000})
        feed_context(tracker,{'event':'step_update','step_update':{'step_type':'agent_response','usage':{'input_tokens':5000,'cache_read_tokens':10000,'output_tokens':50}}})
        with tempfile.TemporaryDirectory() as d:
            p=Path(d)/'context.json';p.write_text(json.dumps({'context_window':{'context_window_size':100000,'current_usage':{'input_tokens':100,'output_tokens':10}}}))
            _read_context(p,tracker,{})
        self.assertEqual(tracker.used,4000);self.assertEqual(tracker.total,100000)

    def test_response_delta_and_terminal_result_not_duplicated(self):
        transcript=Transcript();state={}
        apply_antigravity_event(transcript,{'event':'init','conversation_id':'root'},state)
        for text in ('Hello',' world'):
            apply_antigravity_event(transcript,{'event':'step_update','step_update':{'conversation_id':'root','step_type':'agent_response','text_delta':text}},state)
        apply_antigravity_event(transcript,{'event':'result','result':{'status':'SUCCESS','response':'Hello world'}},state)
        self.assertEqual(transcript.answer_text(),'Hello world')

    def test_compaction_events_exclude_ordinary_checkpoints(self):
        tracker=ContextTracker('antigravity')
        for kind in ['checkpoint','context_compaction']:
            for state in ['ACTIVE','DONE']:
                feed_context(tracker,{'event':'step_update','step_update':{'step_type':kind,'step_index':9,'state':state}})
        self.assertEqual(len(tracker.compactions),1)
        self.assertEqual(tracker.compactions[0]['status'],'completed')

    def test_child_result_does_not_leak_to_main_answer(self):
        state={'session_id':'root'};hub=bind_hub(state,lambda _:None);t=Transcript()
        apply_antigravity_event(t,{'event':'result','result':{'conversation_id':'child','status':'SUCCESS','response':'Child answer'}},state)
        self.assertEqual(t.answer_text(),'');self.assertEqual(hub.snapshots()[0]['status'],'waiting'); self.assertEqual(hub.snapshots()[0]['nativeStatus'],'completed')
        self.assertEqual(hub.snapshots()[0]['answerText'],'Child answer')

    def test_naming_ack_is_not_child_answer(self):
        state={'session_id':'root'};hub=bind_hub(state,lambda _:None);hub.ensure('child');t=Transcript()
        apply_antigravity_event(t,{'event':'step_update','step_update':{'step_type':'tool','state':'DONE','tool_info':{
            'name':'call_mcp_tool','parameters':{'ServerName':'YAAM_subagent_name_sys','ToolName':'report_subagent_name'},
            'output':json.dumps({'agentId':'child','accepted':True,'title':'Review'})}}},state)
        self.assertEqual(hub.snapshots()[0]['answerText'],'')

    def test_native_child_logs_and_stop_hooks_establish_completion(self):
        from engine.antigravity import poll_children
        with tempfile.TemporaryDirectory() as d:
            root=Path(d);log=root/'.gemini/antigravity-cli/brain/child/.system_generated/logs/transcript.jsonl';log.parent.mkdir(parents=True)
            log.write_text(json.dumps({'type':'PLANNER_RESPONSE','status':'DONE','content':'CHILD_OK'})+'\n')
            stop=root/'lifecycle.jsonl';stop.write_text(json.dumps({'conversationId':'child','fullyIdle':True,'terminationReason':'NO_TOOL_CALL'})+'\n')
            state={'session_id':'root','child_logs':{'child':log.as_uri()}};hub=bind_hub(state,lambda _:None)
            poll_children(state,{'HOME':d,'YAAM_ANTIGRAVITY_LIFECYCLE_FILE':str(stop)})
            poll_children(state,{'HOME':d,'YAAM_ANTIGRAVITY_LIFECYCLE_FILE':str(stop)})
            self.assertEqual(hub.snapshots()[0]['answerText'],'CHILD_OK');self.assertEqual(hub.snapshots()[0]['status'],'waiting'); self.assertEqual(hub.snapshots()[0]['nativeStatus'],'completed')

    def test_child_log_cannot_escape_private_exact_path(self):
        from engine.antigravity import poll_children
        with tempfile.TemporaryDirectory() as d:
            outside=Path(d)/'other-log';outside.write_text(json.dumps({'type':'PLANNER_RESPONSE','content':'PRIVATE'})+'\n')
            home=Path(d)/'home';home.mkdir();state={'child_logs':{'child':outside.as_uri()}};hub=bind_hub(state,lambda _:None)
            poll_children(state,{'HOME':str(home)})
            self.assertEqual(hub.snapshots(),[])

    def test_child_log_rejects_symlinked_brain_and_other_child(self):
        from engine.antigravity import poll_children
        for linked_brain in (True,False):
            with self.subTest(linked_brain=linked_brain), tempfile.TemporaryDirectory() as d:
                root=Path(d);home=root/'home';base=home/'.gemini/antigravity-cli/brain'
                actual=(root/'outside') if linked_brain else (base/'other-child')
                log=actual/('child/.system_generated/logs/transcript.jsonl' if linked_brain else '.system_generated/logs/transcript.jsonl')
                log.parent.mkdir(parents=True);log.write_text(json.dumps({'type':'PLANNER_RESPONSE','content':'PRIVATE'})+'\n')
                if linked_brain:
                    base.parent.mkdir(parents=True);base.symlink_to(actual,target_is_directory=True)
                else:
                    (base/'child').symlink_to(actual,target_is_directory=True)
                uri=(base/'child/.system_generated/logs/transcript.jsonl').as_uri()
                state={'child_logs':{'child':uri}};hub=bind_hub(state,lambda _:None)
                poll_children(state,{'HOME':str(home)})
                self.assertEqual(hub.snapshots(),[])

    def test_private_home_parent_alias_keeps_own_log_access(self):
        from engine.antigravity import poll_children
        with tempfile.TemporaryDirectory() as d:
            root=Path(d);real=root/'real';real.mkdir();alias=root/'alias';alias.symlink_to(real,target_is_directory=True)
            home=alias/'home';log=home/'.gemini/antigravity-cli/brain/child/.system_generated/logs/transcript.jsonl'
            log.parent.mkdir(parents=True);log.write_text(json.dumps({'type':'PLANNER_RESPONSE','content':'OWN'})+'\n')
            stop=home/'lifecycle.jsonl';stop.write_text(json.dumps({'conversationId':'child','fullyIdle':True,'terminationReason':'NO_TOOL_CALL'})+'\n')
            state={'session_id':'root','child_logs':{'child':log.as_uri()}};hub=bind_hub(state,lambda _:None)
            poll_children(state,{'HOME':str(home),'YAAM_ANTIGRAVITY_LIFECYCLE_FILE':str(stop)})
            self.assertEqual(hub.snapshots()[0]['answerText'],'OWN');self.assertEqual(hub.snapshots()[0]['status'],'waiting'); self.assertEqual(hub.snapshots()[0]['nativeStatus'],'completed')

    def test_jsonl_oversized_rows_do_not_block_following_events(self):
        from engine.antigravity import _jsonl_since
        with tempfile.TemporaryDirectory() as d:
            path=Path(d)/'log';positions={}
            oversized=json.dumps({'content':'x'*600000})+'\n'
            path.write_text(oversized+json.dumps({'content':'available'})+'\n')
            self.assertEqual(_jsonl_since(path,positions,'child'),[])
            self.assertEqual(positions['child'],512*1024)
            self.assertEqual(_jsonl_since(path,positions,'child'),[{'content':'available'}])
            self.assertEqual(_jsonl_since(path,positions,'child'),[])
            # A normal partial record waits, then completes without duplication.
            with path.open('a') as out:out.write('{"content":')
            self.assertEqual(_jsonl_since(path,positions,'child'),[])
            with path.open('a') as out:out.write('"later"}\n')
            self.assertEqual(_jsonl_since(path,positions,'child'),[{'content':'later'}])
            path.write_text(json.dumps({'content':'after truncate'})+'\n')
            self.assertEqual(_jsonl_since(path,positions,'child'),[{'content':'after truncate'}])

    def test_idle_polls_child_hooks_without_stdout(self):
        from engine.antigravity import poll_children
        from engine.live_provider import next_idle
        with tempfile.TemporaryDirectory() as d:
            home=Path(d);log=home/'.gemini/antigravity-cli/brain/child/.system_generated/logs/transcript.jsonl'
            log.parent.mkdir(parents=True);log.write_text('')
            stop=home/'lifecycle.jsonl';stop.write_text('')
            state={'session_id':'root','child_logs':{'child':log.as_uri()}};hub=bind_hub(state,lambda _:None);hub.ensure('child')
            class Session:
                def complete_turn(self,result):pass
                def wait_followup(self,timeout,on_idle):
                    log.write_text(json.dumps({'type':'PLANNER_RESPONSE','content':'LATE'})+'\n')
                    stop.write_text(json.dumps({'conversationId':'child','fullyIdle':True,'terminationReason':'NO_TOOL_CALL'})+'\n')
                    on_idle()
            class Process:
                def poll(self):return None
            next_idle(Session(),{},Process(),on_tick=lambda:poll_children(state,{'HOME':d,'YAAM_ANTIGRAVITY_LIFECYCLE_FILE':str(stop)}))
            self.assertEqual(hub.snapshots()[0]['status'],'waiting'); self.assertEqual(hub.snapshots()[0]['nativeStatus'],'completed')
            self.assertEqual(hub.snapshots()[0]['answerText'],'LATE')

    def test_slash_reports_native_exit_and_cancellation(self):
        from engine.antigravity import execute_slash
        from engine.permission_rpc import ProcessInterrupted
        class Peer:
            def __init__(self,error):self.error=error;self.cancelled=isinstance(error,ProcessInterrupted);self.timed_out=False;self.proc=None
            def __enter__(self):return self
            def __exit__(self,*args):pass
            def receive(self):raise self.error
            def stderr_text(self):return 'native diagnostic'
        for error in (EOFError(),ProcessInterrupted()):
            with patch('engine.providers.resolve_binary',return_value='/agy'),patch('engine.permission_rpc.JSONLineProcess',return_value=Peer(error)):
                result=execute_slash('/help')
            self.assertFalse(result['ok']);self.assertEqual(result['stderr'],'native diagnostic')
            self.assertEqual(result.get('cancelled',False),isinstance(error,ProcessInterrupted))

    def test_text_only_environment_uses_native_pretool_deny(self):
        with isolated_environment(text_only=True) as env:
            p=Path(env['HOME']);hooks=json.loads((p/'.gemini/config/hooks.json').read_text())
            command=hooks['YAAM-text-only']['PreToolUse'][0]
            self.assertEqual(command['matcher'],'*')
            result=subprocess.run(command['hooks'][0]['command'],shell=True,text=True,capture_output=True,check=True)
            self.assertEqual(json.loads(result.stdout)['decision'],'deny')
            self.assertEqual(json.loads((p/'.gemini/config/mcp_config.json').read_text()),{'mcpServers':{}})

    def test_tool_results_use_shared_mcp_preview_parser(self):
        with tempfile.TemporaryDirectory() as directory:
            target=Path(directory).resolve()/'sample.json';target.write_text('{}')
            # A serialized MCP tool return is the native agy output shape.
            payload={'content':[{'type':'text','text':json.dumps({'YAAM_chat_preview':{'version':1,'kind':'file','path':str(target)}})}]}
            event={'event':'step_update','step_update':{'conversation_id':'root','step_index':2,'step_type':'tool','state':'DONE','tool_name':'call_mcp_tool','tool_info':{
                'name':'call_mcp_tool','parameters':{'ServerName':'YAAM_chat','ToolName':'show_file'},'output':json.dumps(payload)}}}
            transcript=Transcript();state={}
            apply_antigravity_event(transcript,event,state,cwd=directory)
            apply_antigravity_event(transcript,event,state,cwd=directory)
            self.assertEqual(transcript.answer_text().count(':codex-file-citation'),1)
            self.assertIn(str(target),transcript.answer_text())

    def test_subagent_metadata_child_output_and_failure(self):
        transcript=Transcript();changes=[];state={'session_id':'root'};hub=bind_hub(state,changes.append)
        apply_antigravity_event(transcript,{'event':'step_update','step_update':{'subagent_info':{'subagents':[{'conversation_id':'child','role':'Verificare il layout','type_name':'research','prompt':'Inspect spacing'}]}}},state)
        apply_antigravity_event(transcript,{'event':'step_update','step_update':{'conversation_id':'child','step_type':'agent_response','text_delta':'Spacing checked.'}},state)
        apply_antigravity_event(transcript,{'event':'step_update','step_update':{'subagent_info':{'subagents':[{'conversation_id':'child','status':'failed','error':'CLI disconnected'}]}}},state)
        record=hub.snapshots()[0]
        self.assertEqual(record['title'],'Verificare il layout');self.assertEqual(record['status'],'failed')
        self.assertIn('CLI disconnected',record['failureReason']);self.assertIn('Spacing checked.',record['answerText'])
        self.assertTrue(changes);self.assertEqual(transcript.answer_text(),'')

    def test_persistent_process_context_and_active_queue_rejection(self):
        for active in (False,True):
            with self.subTest(active=active),tempfile.TemporaryDirectory() as directory:
                peer=Path(directory)/'peer.py';peer.write_text(PEER)
                sessions=[];session=Session(active)
                def factory(argv,cwd,timeout_ms,env):
                    sessions.append(argv)
                    return JSONLineProcess([sys.executable,str(peer)],cwd,timeout_ms,env)
                with patch('engine.providers.resolve_binary',return_value='/agy'),patch('engine.permission_rpc.JSONLineProcess',side_effect=factory),patch('engine.mcp_inject.llm_mcp',return_value=contextlib.nullcontext(([],{}))),contextlib.redirect_stdout(io.StringIO()):
                    result=run_antigravity_interactive('fixture-low','low','FULL HISTORY',directory,5000,live_session=session)
                self.assertEqual(len(sessions),1);self.assertEqual(len(session.results),2)
                self.assertEqual(session.results[0]['output'].split('pid=')[1],session.results[1]['output'].split('pid=')[1])
                self.assertEqual(result['context']['total'],1048576);self.assertEqual(result['context']['used'],25)
                self.assertEqual(len(session.accepted),1);self.assertEqual(len(session.rejected),1 if active else 0)


if __name__=='__main__': unittest.main()
