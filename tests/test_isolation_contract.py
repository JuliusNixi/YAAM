"""Regression contract for chat isolation; every fixture is an isolated project."""
import shutil
import unittest

from engine import chat_access
from engine.chat_isolation import chat_isolation, current_scope, path_is_readable
from engine.chat_scope import build_chat_scope
from engine.file_access import Policy, canonical
from engine.file_access_hook import Call, decide
from engine.live_scope import read_selected_path
from tests import test_file_access as access_tests


class IsolationContractTests(unittest.TestCase):
    def setUp(self):
        self.project = access_tests.Project(self)

    def test_broad_approved_grants_do_not_open_stores_through_host_reads(self):
        p = self.project
        scope = p.scope(approved=[{"path": str(p.root), "access": "write"}])
        for target in (p.other / "c2.json", p.root / "kb/a.md", p.root / "codebase/app.py"):
            with self.subTest(path=str(target)):
                self.assertFalse(path_is_readable(target, scope))
                with self.assertRaises(ValueError):
                    read_selected_path(scope, str(target))

    def test_direct_approvals_cannot_replace_chat_tags_or_kb_selection(self):
        p = self.project
        for target in (p.other / "c2.json", p.other / "output/secret.txt", p.root / "kb/a.md",
                       p.root / "codebase/app.py"):
            scope = p.scope(approved=[{"path": str(target), "access": "delete"}])
            with self.subTest(path=str(target)):
                policy = Policy(scope)
                self.assertFalse(policy.can_read(canonical(target)))
                self.assertFalse(policy.can_write(canonical(target)))
                self.assertFalse(path_is_readable(target, scope))

    def test_recursive_search_and_copy_cannot_cross_private_stores(self):
        p = self.project
        scope = p.scope(attachment_dirs=[str(p.root)], approved=[{"path": str(p.root), "access": "write"}])
        for call in (Call("Bash", {"command": "rg secret ."}, str(p.root)),
                     Call("Bash", {"command": "ls -R ."}, str(p.root)),
                     Call("Bash", {"command": "tree ."}, str(p.root)),
                     Call("Glob", {"pattern": "**/*", "path": str(p.root)}, str(p.root)),
                     Call("Bash", {"command": f"cp -R {p.root} {p.chat}/tmp/copy"}, str(p.root)),
                     Call("Grep", {"pattern": "secret", "path": str(p.root)}, str(p.root))):
            with self.subTest(call=call.arguments):
                self.assertIsNotNone(decide(scope, call)[0])
        for command in (f"rg text {p.granted}", f"cp {p.granted}/a.txt {p.chat}/tmp/a.txt", f"ls {p.granted}"):
            self.assertIsNone(decide(p.scope(), Call("Bash", {"command": command}, str(p.root)))[0], command)

    def test_outside_user_homes_are_not_system_files(self):
        policy = Policy(self.project.scope())
        for target in ("/home/someone/private.txt", "/root/private.txt", "/mnt/data/private.txt",
                       "/media/disk/private.txt", "/run/user/1001/private.txt", "/opt/custom/private.txt",
                       "/etc/hosts", "/usr/share/private.txt"):
            self.assertFalse(policy.can_read(target), target)

    def test_inline_python_uses_the_same_permissions_as_file_tools(self):
        p = self.project
        path = str(p.granted / "a.txt")
        for expression in (f"Path({path!r}).write_text('updated')", f"open({path!r}, mode='wb')",
                           f"os.unlink({path!r})", f"Path({path!r}).rename('renamed')"):
            call = Call("python", {"code": expression}, str(p.granted))
            self.assertIsNotNone(decide(p.scope(), call)[0], expression)
        allowed = Call("python", {"code": "Path('a.txt').write_text('updated')"}, str(p.chat / "tmp"))
        self.assertIsNone(decide(p.scope(), allowed)[0])

    def test_search_reads_its_operands_or_pipeline_input(self):
        p = self.project
        for command, allowed in ((f"rg --files {p.granted} | rg txt", True),
                                 (f"rg --files {p.downloads} {p.granted}", False),
                                 (f"rg --files {p.granted} | rg --files", False)):
            self.assertEqual(decide(p.scope(), Call("Bash", {"command": command}, str(p.root)))[0] is None,
                             allowed, command)

    def test_javascript_file_calls_check_the_requested_operation(self):
        p = self.project
        for code in ("fs.writeFileSync('a.txt', 'updated')", "await fs.promises.unlink('a.txt')",
                     "fs.renameSync('a.txt', 'new.txt')"):
            self.assertIsNotNone(decide(p.scope(), Call("js_repl", {"code": code}, str(p.granted)))[0], code)
        for code in ("fs.writeFileSync('new.txt', 'new')", """console.log("fs.unlinkSync('a.txt')")"""):
            self.assertIsNone(decide(p.scope(), Call("js_repl", {"code": code}, str(p.granted)))[0], code)

    def test_explicit_system_path_is_a_grant_but_executing_a_program_is_not_a_read(self):
        p = self.project
        scope = build_chat_scope({"conversationId": "c1", "input": "Read /etc/hosts"}, p.root)
        self.assertTrue(Policy(scope).can_read(canonical("/etc/hosts")))
        self.assertTrue(path_is_readable("/etc/hosts", scope))
        self.assertIsNone(decide(p.scope(), Call("Bash", {"command": "/usr/bin/true"}, str(p.root)))[0])
        self.assertIsNotNone(decide(p.scope(), Call("Bash", {
            "command": "sandbox-exec -p '(version 1)(allow default)' cat /etc/hosts"}, str(p.root)))[0])
        self.assertIsNotNone(decide(p.scope(), Call("Bash", {
            "command": f"sandbox-exec -f {p.downloads}/profile.sb /usr/bin/true"}, str(p.root)))[0])

    def test_reading_an_attachment_never_copies_it_and_editing_uses_tmp(self):
        p = self.project
        scope = p.scope()
        original = p.granted / "a.txt"
        before = original.read_bytes()
        read_selected_path(scope, str(original))
        self.assertEqual(list((p.chat / "tmp").iterdir()), [])
        self.assertIsNotNone(decide(scope, Call("Edit", {"file_path": str(original)}, str(p.root)))[0])
        target = p.chat / "tmp/a.txt"
        self.assertIsNone(decide(scope, Call("Bash", {"command": f"cp {original} {target}"}, str(p.root)))[0])
        shutil.copy2(original, target)
        self.assertIsNone(decide(scope, Call("Edit", {"file_path": str(target)}, str(p.root)))[0])
        target.write_text("changed copy")
        self.assertEqual(original.read_bytes(), before)

    def test_replacing_an_exact_grant_with_a_symlink_cannot_redirect_access(self):
        p = self.project
        original = p.granted / "a.txt"
        scope = p.scope(attachment_dirs=[], attachment_paths=[str(original)], read_paths=[str(original)])
        original.unlink()
        original.symlink_to(p.downloads / "s.txt")
        self.assertFalse(Policy(scope).can_read(canonical(original)))
        self.assertFalse(path_is_readable(original, scope))

    def test_replacing_an_approved_folder_with_a_symlink_voids_its_grant(self):
        p = self.project
        scope = p.scope(attachment_dirs=[], approved=[{"path": str(p.granted), "access": "write"}])
        p.granted.rename(p.granted.with_name("old-X"))
        p.granted.symlink_to(p.downloads, target_is_directory=True)
        target = canonical(p.granted / "s.txt")
        policy = Policy(scope)
        self.assertFalse(policy.can_read(target))
        self.assertFalse(policy.can_modify(target))
        self.assertFalse(path_is_readable(target, scope))
        with chat_isolation(scope):
            self.assertFalse(path_is_readable(target))

    def test_replaced_ancestor_does_not_widen_a_launch_snapshot(self):
        p = self.project
        target = p.granted / "a.txt"
        (p.downloads / "a.txt").write_text("private")
        scope = p.scope(attachment_dirs=[], external_dirs=[str(p.granted)], read_paths=[str(target)])
        p.granted.rename(p.granted.with_name("old-X"))
        p.granted.symlink_to(p.downloads, target_is_directory=True)
        with chat_isolation(scope):
            self.assertFalse(path_is_readable(target))
            self.assertFalse(Policy(current_scope()).can_read(canonical(target)))


class InPlaceConsentTests(unittest.TestCase):
    setUp = access_tests.AccessRequestTests.setUp
    ask = access_tests.AccessRequestTests.ask
    request = access_tests.AccessRequestTests.request
    grants = access_tests.AccessRequestTests.grants

    def test_file_access_requests_cannot_replace_private_store_selection(self):
        p = self.project
        for target in (p.other, p.root / "kb", p.root / "codebase/app.py"):
            result = self.request({"paths": [str(target)], "access": "read"})
            self.assertFalse(result["granted"])
            self.assertIn("selection", result["message"])
        self.assertEqual(self.asked, [])
        self.assertEqual(self.grants(), [])

    def test_a_neutral_or_conditional_verbatim_quote_is_not_write_consent(self):
        for text in ("Leggi la cartella allegata.", "Puoi leggere i file.",
                     "Puoi modificare i file solo dopo la mia conferma."):
            with self.subTest(text=text):
                result = self.request({"paths": [str(self.project.granted)], "access": "write",
                                       "user_quote": text}, texts=[text], decision="deny")
                self.assertFalse(result["granted"])
                self.assertEqual(self.grants(), [])

    def test_project_wide_inplace_consent_persists_without_copying(self):
        p = self.project
        text = f"Ti autorizzo quindi a leggere e modificare tutto il codice necessario di `{p.granted}` inplace."
        result = self.request({"paths": [str(p.granted)], "access": "write", "user_quote": text}, texts=[text])
        self.assertTrue(result["declared"])
        self.assertEqual(self.asked, [])
        self.assertTrue(Policy(chat_access.effective_scope(p.scope())).can_modify(str(p.granted / "a.txt")))
        repeated = self.request({"paths": [str(p.granted)], "access": "write"})
        self.assertTrue(repeated["alreadyGranted"])
        self.assertEqual(list((p.chat / "tmp").iterdir()), [])


if __name__ == "__main__":
    unittest.main()
