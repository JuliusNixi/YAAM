"""A successful parent retains delegated work. A failed parent leaves it for recovery."""
import contextlib
import io
import os
from pathlib import Path
import queue
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

from engine import runtime
from engine.live_chat import LiveChatSession
from engine.permission_rpc import JSONLineProcess
from engine.subagents import bind_hub
from engine.subagent_name_mcp import naming_scope
from tests.test_background_subagents import PEER, Transport


class NativeTaskLifetimeTests(unittest.TestCase):
    def setUp(self): runtime.reset()
    def tearDown(self): runtime.reset()

    def run_peer(self, provider, *, live=False, failed=False, denied=False):
        from engine.antigravity import run_antigravity_interactive
        from engine.codex_permissions import run_codex_interactive
        from engine.permission_clis import run_claude_interactive, run_grok_interactive
        from engine.qwen import run_qwen_interactive
        adapters={'openai':run_codex_interactive,'claude':run_claude_interactive,'grok':run_grok_interactive,
                  'qwen':run_qwen_interactive,'antigravity':run_antigravity_interactive}
        peer=PEER
        if failed:
            peer=peer.replace("'is_error':False,'result':'Started child'", "'is_error':True,'result':'Parent failed'")
            peer=peer.replace("'id':'parent-turn','status':'completed'", "'id':'parent-turn','status':'failed','error':{'message':'Parent failed'}")
            # Fail the initial response only, not the later verification turn.
            before, initial = peer.split(" if provider == 'openai':\n  emit({'method':'thread/started'", 1)
            peer = before + " if provider == 'openai':\n  emit({'method':'thread/started'" + initial.replace("{'id':identity,'result':{'stopReason':'end_turn'}}", "{'id':identity,'error':{'message':'Parent failed'}}")
            peer=peer.replace("'status':'SUCCESS','response':'Started child'", "'status':'FAILED','error':'Parent failed','response':'Started child'")
        if denied:
            peer=peer.replace("'status':'SUCCESS','response':'Started child'", "'status':'SUCCESS','response':'Started child','denied_actions':[{'action':'blocked parent action'}]")
        events, processes = [], []
        session=LiveChatSession({'requestId':'parent','idleTimeoutMs':20},Transport(),events.append,None) if live else None
        with tempfile.TemporaryDirectory(dir=os.environ.get('YAAM_CHAT_TEMP_DIR')) as temporary, naming_scope() as bridge:
            def factory(argv,cwd,timeout_ms=0,extra_env=None):
                process=JSONLineProcess([sys.executable,'-u','-c',peer,provider,'.18'],cwd,3000,
                                        {**(extra_env or {}), **bridge.spec()['env']})
                processes.append(process)
                return process
            target={'openai':'engine.permission_rpc.JSONLineProcess','antigravity':'engine.permission_rpc.JSONLineProcess',
                    'qwen':'engine.qwen.JSONLineProcess'}.get(provider,'engine.permission_clis.JSONLineProcess')
            # Capture hidden lifecycle hubs; these deliberately have no UI callback.
            hubs=[]
            actual_bind=bind_hub
            def record_bind(*args,**kwargs):
                hub=actual_bind(*args,**kwargs)
                if hub is not None:hubs.append(hub)
                return hub
            with patch('engine.providers.resolve_binary',return_value=str(Path(__file__).resolve().parent / "fixtures/fake_llm.py")), \
                 patch('engine.qwen._binary',return_value='/synthetic'), \
                 patch('engine.subagents.bind_hub',side_effect=record_bind), \
                 patch('engine.mcp_inject.llm_mcp',return_value=contextlib.nullcontext(([],{}))), \
                 patch('engine.qwen.qwen_environment',return_value=contextlib.nullcontext(([],{'QWEN_RUNTIME_DIR':str(Path(temporary)/'qwen-runtime')}))), \
                 patch('engine.antigravity.isolated_environment',return_value=contextlib.nullcontext({'HOME':temporary})), \
                 patch(target,side_effect=factory), contextlib.redirect_stdout(io.StringIO()):
                started=time.monotonic()
                result=adapters[provider]('synthetic','','Start a child',temporary,live_session=session)
            if not failed and not denied:
                self.assertGreaterEqual(time.monotonic()-started,.18)
        self.assertEqual(len(processes),1)
        self.assertIsNotNone(processes[0].proc.poll())
        self.assertTrue(hubs)
        child=hubs[0].sessions['synthetic-child']
        if failed or denied:
            self.assertNotEqual(child.snapshot()["status"], "completed")
            self.assertTrue(hubs[0].has_unresolved())
            self.assertFalse(child.resolution)
            return result, events
        self.assertEqual(child.status,'completed')
        self.assertEqual(child.transcript.answer_text(),'Ciao!')
        self.assertFalse(hubs[0].has_running())
        self.assertTrue(child.resolution)
        self.assertFalse(hubs[0].has_unresolved())
        return result,events

    def test_five_providers_keep_one_shot_children_without_ui_callback(self):
        for provider in ('claude','openai','grok','qwen','antigravity'):
            with self.subTest(provider=provider):
                result,_=self.run_peer(provider)
                self.assertEqual(result['code'],0,result)

    def test_failed_parent_leaves_unresolved_children_in_all_five_providers(self):
        for provider in ('claude','openai','grok','qwen','antigravity'):
            for live in (False,True):
                with self.subTest(provider=provider,live=live):
                    result,events=self.run_peer(provider,live=live,failed=True)
                    self.assertNotEqual(result['code'],0,result)
                    if live:
                        self.assertNotIn('active',[e.get('status') for e in events])

    def test_antigravity_blocked_permission_leaves_children_unresolved(self):
        for live in (False,True):
            with self.subTest(live=live):
                result,_=self.run_peer('antigravity',live=live,denied=True)
                self.assertEqual(result['code'],1,result)
                self.assertIn('permission',result['errorKey'].lower())

    def test_automatic_close_during_child_work_is_refused_but_explicit_close_remains(self):
        incoming=queue.Queue()
        class Input(Transport):
            def receive_message(self,timeout=0):
                try:return incoming.get_nowait()
                except queue.Empty:return None
        events=[]
        session=LiveChatSession({'requestId':'parent'},Input(),events.append,None)
        session.completed=True
        session.set_background_activity(True)
        incoming.put({'type':'close_session'})
        session.poll_followup()
        self.assertFalse(session.closed)
        self.assertEqual(events[-1]['status'],'background')
        incoming.put({'type':'close_session','force':True})
        session.poll_followup()
        self.assertTrue(session.closed)

    def test_native_status_distinguishes_manual_resolution_and_real_completion(self):
        hub=bind_hub({},None,lifecycle=True)
        child=hub.ensure('child',prompt='Work')
        child.resolution={'summary':'Done elsewhere','previousStatus':'running','source':'llm','resolvedAt':'2026-10-04T16:00:00Z'}
        self.assertEqual(child.snapshot()['status'],'completed')
        self.assertEqual(child.snapshot()['nativeStatus'],'running')
        self.assertTrue(hub.has_running())
        hub.complete('child',output='Actual result')
        self.assertEqual(child.snapshot()['nativeStatus'],'completed')
        self.assertFalse(hub.has_running())


if __name__=='__main__':unittest.main()
