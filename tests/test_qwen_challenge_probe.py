"""Security checks for the isolated feasibility fixture, not production routing."""
from concurrent.futures import ThreadPoolExecutor
import time
import unittest

from scripts.probe_qwen_yolo_challenge import ChallengeRouter, FIELD, MARKER, NATIVE_TOOL, SERVER, TOOL


class ChallengeProbeTests(unittest.TestCase):
    def setUp(self):
        self.router=ChallengeRouter()
        self.router.scopes={"first":"scope-first", "second":"scope-second"}
        self.router.native_sessions={"first":"session", "second":"session"}
        self.args={"value":"identical"}

    def event(self, caller="first", **extra):
        return {"hook_event_name":"PreToolUse","permission_mode":"yolo","tool_name":NATIVE_TOOL,
                "agent_id":caller,"session_id":"session","tool_input":self.args,**extra}

    def issue(self, caller="first"):
        denial=self.router.hook(self.event(caller),self.router.hook_key)["deny"]
        return denial.split(";",1)[0].removeprefix(MARKER)

    def activate(self, token, caller="first", **extra):
        return self.router.hook(self.event(caller,tool_input={**self.args,FIELD:token},**extra),self.router.hook_key)

    def redeem(self, token, **extra):
        fields={"server":SERVER,"tool":TOOL,"arguments":self.args,"token":token,"key":self.router.server_key,**extra}
        return self.router.redeem(**fields)

    def test_disclosed_challenge_is_unusable_before_native_validation(self):
        token=self.issue()
        with self.assertRaisesRegex(ValueError,"before its caller"):
            self.redeem(token)
        self.activate(token)
        self.assertEqual(self.redeem(token)["scope"],"scope-first")

    def test_same_arguments_concurrent_callers_cannot_exchange_tokens(self):
        tokens={caller:self.issue(caller) for caller in self.router.scopes}
        for caller,peer in (("first","second"),("second","first")):
            with self.assertRaisesRegex(ValueError,"mismatch"):
                self.activate(tokens[peer],caller)
            with self.assertRaisesRegex(ValueError,"before its caller"):
                self.redeem(tokens[peer])
        def execute(caller):
            self.activate(tokens[caller],caller)
            return self.redeem(tokens[caller])["caller"]
        with ThreadPoolExecutor(max_workers=2) as pool:
            self.assertEqual(list(pool.map(execute,tokens)),list(tokens))

    def test_credentials_are_not_interchangeable(self):
        with self.assertRaisesRegex(ValueError,"Hook authentication"):
            self.router.hook(self.event(),self.router.server_key)
        token=self.issue();self.activate(token)
        with self.assertRaisesRegex(ValueError,"MCP authentication"):
            self.redeem(token,key=self.router.hook_key)
        self.assertEqual(self.redeem(token)["caller"],"first")

    def test_signature_other_ticket_domain_and_model_identity_are_rejected(self):
        token=self.issue()
        for value in (token[:-1]+("0" if token[-1]!="0" else "1"),"a"*64,None):
            with self.assertRaises(ValueError):
                self.redeem(value)
        with self.assertRaisesRegex(ValueError,"Invalid exact"):
            self.router.hook(self.event(tool_input={**self.args,FIELD:token,"agent_id":"second"}),self.router.hook_key)
        self.assertEqual(self.router.pending[token]["phase"],"challenge")

    def test_session_and_operation_are_bound_before_activation(self):
        token=self.issue()
        for extra in ({"session_id":"other"},{"tool_name":"mcp__other__scope_echo"},
                      {"tool_input":{"value":"different",FIELD:token}},{"permission_mode":"plan"}):
            with self.assertRaises(ValueError):
                self.router.hook({**self.event(tool_input={**self.args,FIELD:token}),**extra},self.router.hook_key)
        self.assertEqual(self.router.pending[token]["phase"],"challenge")

    def test_exact_operation_rechecked_at_redemption(self):
        token=self.issue();self.activate(token)
        for extra in ({"server":"other"},{"tool":"different"},{"arguments":{"value":"changed"}}):
            with self.assertRaisesRegex(ValueError,"operation mismatch"):
                self.redeem(token,**extra)
        self.assertEqual(self.redeem(token)["value"],"identical")

    def test_expiry_applies_before_and_after_validation(self):
        for activate in (False,True):
            with self.subTest(activate=activate):
                token=self.issue()
                if activate:self.activate(token)
                self.router.pending[token]["expires"]=time.monotonic()-1
                with self.assertRaisesRegex(ValueError,"Expired"):
                    self.activate(token)
                with self.assertRaisesRegex(ValueError,"Expired"):
                    self.redeem(token)

    def test_scope_revocation_applies_before_and_after_validation(self):
        token=self.issue()
        self.router.scopes["first"]="changed"
        with self.assertRaisesRegex(ValueError,"scope revoked"):
            self.activate(token)
        token=self.issue();self.activate(token)
        self.router.scopes.pop("first")
        with self.assertRaisesRegex(ValueError,"scope revoked"):
            self.redeem(token)

    def test_activated_and_consumed_capabilities_cannot_be_replayed(self):
        token=self.issue();self.activate(token)
        with self.assertRaisesRegex(ValueError,"mismatch"):
            self.activate(token,"second")
        with self.assertRaisesRegex(ValueError,"already been validated"):
            self.activate(token)
        self.redeem(token)
        with self.assertRaisesRegex(ValueError,"already consumed"):
            self.activate(token)
        with self.assertRaisesRegex(ValueError,"already consumed"):
            self.redeem(token)

    def test_unknown_native_caller_cannot_request_a_challenge(self):
        with self.assertRaisesRegex(ValueError,"Unknown trusted native caller"):
            self.router.hook(self.event("unknown"),self.router.hook_key)
        self.assertFalse(self.router.pending)

    def test_native_session_replacement_revokes_an_activated_ticket(self):
        token=self.issue();self.activate(token)
        self.router.native_sessions["first"]="new-session"
        with self.assertRaisesRegex(ValueError,"Native session changed"):
            self.redeem(token)


if __name__=="__main__":
    unittest.main()
