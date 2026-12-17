"""The Antigravity login survives YAAM's private homes (engine.antigravity_login).

The fixture CLI does what agy 1.5 does with its token files: Go's
``os.WriteFile`` (follows links, creates the file), ``os.Remove`` (removes
the link itself) and a marker published through a temporary file renamed
over the old one. The "keychain" is a fixture file outside every home, as the
real one is managed by the system, so the tests never touch a real keychain.
"""

import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

from engine import antigravity, antigravity_login, runtime
from engine.antigravity import isolated_environment
from engine.antigravity_login import (
    KEYRING_MARKERS, TOKEN_FILES, login_snapshot, publish_login, share_login, startup_turn,
)

CLI_TOKEN = ".gemini/antigravity-cli/antigravity-oauth-token"
CLI_MARKER = ".gemini/antigravity-cli/cache/antigravity-keyring-unavailable"

# What agy does when the keychain write of a renewed token fails:
# fallbackSaveTokenToFile writes $HOME/<token file>, removeKeyringQuietly
# clears the keychain entry. Then it answers the report normally.
FALLBACK_CLI = r'''
import json, os, sys, time
from pathlib import Path
home = Path(os.environ["HOME"])
log = os.environ.get("FIXTURE_LOG")
if log:
    with open(log, "a") as f: f.write("start %.4f %d\n" % (time.time(), os.getpid()))
item = Path(os.environ["FIXTURE_KEYCHAIN"])
token = item.read_text() if item.exists() else ""
path = home / ".gemini/antigravity-cli/antigravity-oauth-token"
if not token and os.path.exists(path):
    token = path.read_text()
if not token:
    print("Please sign in to view available models"); sys.exit(1)
if os.environ.get("FIXTURE_RENEW_FAILS") == "1":
    path.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    os.write(fd, json.dumps({"refresh_token": json.loads(token)["refresh_token"], "access_token": "renewed"}).encode())
    os.close(fd)
    item.unlink()
time.sleep(float(os.environ.get("FIXTURE_SECONDS", "0")))
if log:
    with open(log, "a") as f: f.write("end %.4f %d\n" % (time.time(), os.getpid()))
print("fixture-model\tFixture Model")
'''


class LoginFilesTests(unittest.TestCase):
    def setUp(self):
        runtime.reset()
        self.root = Path(tempfile.mkdtemp(prefix="YAAM-agy-login-")).resolve()
        self.addCleanup(shutil.rmtree, self.root, True)
        self.home = self.root / "home"
        (self.home / ".gemini/antigravity-cli/cache").mkdir(parents=True)
        (self.home / "Library/Keychains").mkdir(parents=True)
        self.private = self.root / "private"
        (self.private / ".gemini/antigravity-cli").mkdir(parents=True)

    def tearDown(self):
        runtime.reset()

    def test_links_point_to_the_users_files_even_before_they_exist(self):
        linked = share_login(self.private, self.home)
        # ~/.gemini/cache does not exist: its marker is not linked, nor created.
        self.assertEqual(linked, [CLI_TOKEN, ".gemini/jetski-standalone-oauth-token", CLI_MARKER])
        self.assertFalse((self.home / ".gemini/cache").exists())
        for relative in linked:
            link = self.private / relative
            self.assertTrue(link.is_symlink(), relative)
            self.assertEqual(os.readlink(link), str(self.home / relative))
            self.assertFalse(link.exists(), "a link to a file the CLI has not written yet")

    def test_nothing_is_created_in_a_home_where_the_cli_never_ran(self):
        empty = self.root / "empty-home"
        empty.mkdir()
        self.assertEqual(share_login(self.private, empty), [])
        self.assertEqual(list(empty.iterdir()), [])

    def test_go_writes_land_in_the_users_file_and_removals_only_drop_the_link(self):
        share_login(self.private, self.home)
        token = self.private / CLI_TOKEN
        # os.WriteFile: open(O_CREAT|O_TRUNC) follows the link.
        fd = os.open(token, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        os.write(fd, b'{"refresh_token":"kept"}')
        os.close(fd)
        self.assertEqual((self.home / CLI_TOKEN).read_text(), '{"refresh_token":"kept"}')
        # os.Remove after a migration back to the keychain: the link goes, the file stays.
        os.remove(token)
        self.assertEqual((self.home / CLI_TOKEN).read_text(), '{"refresh_token":"kept"}')

    def test_a_marker_is_read_through_the_link_and_replaced_privately(self):
        (self.home / CLI_MARKER).write_text("2026-11-13T10:00:00Z")
        share_login(self.private, self.home)
        marker = self.private / CLI_MARKER
        self.assertEqual(marker.read_text(), "2026-11-13T10:00:00Z")
        # memoizeKeyringTimeout: CreateTemp next to the marker, then rename over it.
        temporary = marker.with_name("keyring-marker-123")
        temporary.write_text("2026-11-13T11:00:00Z")
        os.rename(temporary, marker)
        self.assertFalse(marker.is_symlink())
        self.assertEqual((self.home / CLI_MARKER).read_text(), "2026-11-13T10:00:00Z")

    def test_a_private_token_file_is_saved_to_the_user_before_the_home_goes(self):
        share_login(self.private, self.home)
        token = self.private / CLI_TOKEN
        os.remove(token)  # the CLI dropped the link ...
        token.write_text('{"refresh_token":"renewed"}')  # ... and later fell back to a new file
        self.assertEqual(publish_login(self.private, self.home), [CLI_TOKEN])
        saved = self.home / CLI_TOKEN
        self.assertEqual(saved.read_text(), '{"refresh_token":"renewed"}')
        self.assertEqual(saved.stat().st_mode & 0o777, 0o600)
        self.assertEqual(sorted(p.name for p in saved.parent.iterdir()),
                         ["antigravity-oauth-token", "cache"], "no temporary file is left behind")
        # Same content: nothing to do.
        self.assertEqual(publish_login(self.private, self.home), [])

    def test_a_login_removed_during_the_run_is_not_brought_back(self):
        (self.home / CLI_TOKEN).write_text('{"refresh_token":"user"}')
        existed = login_snapshot(self.home)
        self.assertEqual(existed, {CLI_TOKEN})
        share_login(self.private, self.home)
        token = self.private / CLI_TOKEN
        os.remove(token)
        token.write_text('{"refresh_token":"private"}')
        (self.home / CLI_TOKEN).unlink()  # the user signed out in the terminal meanwhile
        self.assertEqual(publish_login(self.private, self.home, existed), [])
        self.assertFalse((self.home / CLI_TOKEN).exists())
        # A login file that was not there at the start is still saved.
        self.assertEqual(login_snapshot(self.home), frozenset())
        self.assertEqual(publish_login(self.private, self.home, frozenset()), [CLI_TOKEN])

    def test_a_newer_user_token_is_not_replaced_by_an_older_private_one(self):
        token = self.private / CLI_TOKEN
        token.write_text('{"refresh_token":"older"}')
        os.utime(token, (time.time() - 60, time.time() - 60))
        (self.home / CLI_TOKEN).write_text('{"refresh_token":"newer"}')
        self.assertEqual(publish_login(self.private, self.home), [])
        self.assertEqual((self.home / CLI_TOKEN).read_text(), '{"refresh_token":"newer"}')

    def test_links_are_never_published_and_an_empty_file_is_ignored(self):
        share_login(self.private, self.home)
        (self.home / CLI_TOKEN).write_text('{"refresh_token":"user"}')
        self.assertEqual(publish_login(self.private, self.home), [])
        os.remove(self.private / CLI_TOKEN)
        (self.private / CLI_TOKEN).write_text("")
        self.assertEqual(publish_login(self.private, self.home), [])
        self.assertEqual((self.home / CLI_TOKEN).read_text(), '{"refresh_token":"user"}')

    def test_private_home_links_to_the_login_and_cleanup_keeps_it(self):
        with patch.dict(os.environ, {"HOME": str(self.home)}):
            with isolated_environment() as env:
                private = Path(env["HOME"])
                link = private / CLI_TOKEN
                self.assertTrue(link.is_symlink())
                self.assertEqual(os.readlink(link), str(self.home / CLI_TOKEN))
                self.assertTrue((private / ".gemini/antigravity-cli/settings.json").is_file(),
                                "the CLI's settings stay private")
                link.write_text('{"refresh_token":"fallback"}')
            self.assertFalse(private.exists())
        self.assertEqual((self.home / CLI_TOKEN).read_text(), '{"refresh_token":"fallback"}')
        self.assertTrue((self.home / "Library/Keychains").is_dir())

    def test_a_token_written_privately_during_a_run_is_published_on_exit(self):
        with patch.dict(os.environ, {"HOME": str(self.home)}):
            with isolated_environment() as env:
                link = Path(env["HOME"]) / CLI_TOKEN
                os.remove(link)
                link.write_text('{"refresh_token":"private"}')
        self.assertEqual((self.home / CLI_TOKEN).read_text(), '{"refresh_token":"private"}')

    def test_a_sign_out_during_a_run_stays_a_sign_out(self):
        (self.home / CLI_TOKEN).write_text('{"refresh_token":"user"}')
        with patch.dict(os.environ, {"HOME": str(self.home)}):
            with isolated_environment() as env:
                link = Path(env["HOME"]) / CLI_TOKEN
                os.remove(link)
                link.write_text('{"refresh_token":"private"}')
                (self.home / CLI_TOKEN).unlink()  # agy logout in the terminal
        self.assertFalse((self.home / CLI_TOKEN).exists())


class ProbeKeepsTheLoginTests(unittest.TestCase):
    """The reported failure, end to end: a keychain fallback during a YAAM report."""

    def setUp(self):
        runtime.reset()
        self.root = Path(tempfile.mkdtemp(prefix="YAAM-agy-probe-")).resolve()
        self.addCleanup(shutil.rmtree, self.root, True)
        self.home = self.root / "home"
        (self.home / ".gemini/antigravity-cli").mkdir(parents=True)
        (self.home / "Library/Keychains").mkdir(parents=True)
        self.keychain = self.root / "keychain/agy-login"
        self.keychain.parent.mkdir()
        self.keychain.write_text(json.dumps({"refresh_token": "signed-in"}))
        self.cli = self.root / "bin/agy"
        self.cli.parent.mkdir()
        self.cli.write_text(f"#!{sys.executable}\n{FALLBACK_CLI}")
        self.cli.chmod(0o755)

    def tearDown(self):
        runtime.reset()

    def run_cli(self, home, **env):
        """The same CLI in a terminal: HOME is the user's own."""
        return subprocess.run([str(self.cli), "models"],
                              env={**os.environ, "HOME": str(home), "FIXTURE_KEYCHAIN": str(self.keychain), **env},
                              capture_output=True, text=True, timeout=30)

    def test_a_fallback_inside_yaam_leaves_the_terminal_signed_in(self):
        with patch.dict(os.environ, {"HOME": str(self.home), "FIXTURE_KEYCHAIN": str(self.keychain),
                                     "FIXTURE_RENEW_FAILS": "1"}), \
                patch("engine.providers.resolve_binary", return_value=str(self.cli)), \
                patch.object(antigravity_login, "STARTUP_WINDOW", 0):
            proc = antigravity._probe(["models"])
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("fixture-model", proc.stdout)
        # The keychain entry was cleared, as the CLI does; the login moved to the user's file.
        self.assertFalse(self.keychain.exists())
        saved = json.loads((self.home / CLI_TOKEN).read_text())
        self.assertEqual(saved["refresh_token"], "signed-in")
        terminal = self.run_cli(self.home)
        self.assertEqual(terminal.returncode, 0, terminal.stdout)
        self.assertIn("fixture-model", terminal.stdout)
        # And YAAM's next report still finds it.
        with patch.dict(os.environ, {"HOME": str(self.home), "FIXTURE_KEYCHAIN": str(self.keychain)}), \
                patch("engine.providers.resolve_binary", return_value=str(self.cli)):
            self.assertTrue(antigravity.connection_status()["connected"])

    def test_without_the_link_the_same_fallback_signed_the_user_out(self):
        """The failure this guards against, reproduced with linking disabled."""
        with patch.dict(os.environ, {"HOME": str(self.home), "FIXTURE_KEYCHAIN": str(self.keychain),
                                     "FIXTURE_RENEW_FAILS": "1"}), \
                patch("engine.providers.resolve_binary", return_value=str(self.cli)), \
                patch("engine.antigravity_login.share_login", return_value=[]), \
                patch("engine.antigravity_login.publish_login", return_value=[]):
            proc = antigravity._probe(["models"])
        self.assertEqual(proc.returncode, 0)
        self.assertFalse((self.home / CLI_TOKEN).exists())
        self.assertIn("Please sign in", self.run_cli(self.home).stdout)


@unittest.skipUnless(sys.platform == "darwin", "the shared keychain is macOS-only")
class StartupTurnTests(unittest.TestCase):
    def setUp(self):
        runtime.reset()
        self.root = Path(tempfile.mkdtemp(prefix="YAAM-agy-turn-")).resolve()
        self.addCleanup(shutil.rmtree, self.root, True)
        self.home = self.root / "home"
        (self.home / "Library/Keychains").mkdir(parents=True)
        self.lock = self.home / antigravity_login.STARTUP_LOCK

    def tearDown(self):
        runtime.reset()

    def stamp(self, seconds_ago):
        self.lock.parent.mkdir(parents=True, exist_ok=True)
        self.lock.write_text(f"1:{time.time() - seconds_ago:.3f}")

    def test_a_start_after_a_quiet_period_runs_alone_then_others_start_together(self):
        order = []

        def start(name, seconds):
            with startup_turn(self.home):
                order.append(("start", name, time.monotonic()))
                time.sleep(seconds)
                order.append(("end", name, time.monotonic()))

        first = threading.Thread(target=start, args=("first", 0.4))
        first.start()
        time.sleep(0.1)
        others = [threading.Thread(target=start, args=(f"other{i}", 0.3)) for i in range(3)]
        for thread in others:
            thread.start()
        for thread in [first, *others]:
            thread.join(10)
        starts = {name: at for kind, name, at in order if kind == "start"}
        ends = {name: at for kind, name, at in order if kind == "end"}
        for i in range(3):
            self.assertGreaterEqual(starts[f"other{i}"], ends["first"] - 0.01,
                                    "the renewing start runs alone")
        # Then the others no longer wait for each other.
        latest = max(starts[f"other{i}"] for i in range(3))
        earliest_end = min(ends[f"other{i}"] for i in range(3))
        self.assertLess(latest, earliest_end)
        self.assertTrue(self.lock.is_file())

    def test_a_recent_start_lets_the_next_one_go_at_once(self):
        self.stamp(10)
        with startup_turn(self.home) as turn:
            self.assertIsInstance(turn, antigravity_login._NoTurn)

    def test_a_start_stamped_just_ahead_is_recent_and_one_far_ahead_is_stale(self):
        self.stamp(-0.5)  # a start made a moment ago, or a small clock step
        with startup_turn(self.home) as turn:
            self.assertIsInstance(turn, antigravity_login._NoTurn)
        self.stamp(-3600)  # written before the clock was set back
        with startup_turn(self.home) as turn:
            self.assertIsInstance(turn, antigravity_login._Turn)

    def test_a_stale_start_takes_the_turn_again(self):
        self.stamp(antigravity_login.STARTUP_WINDOW + 5)
        with startup_turn(self.home) as turn:
            self.assertIsInstance(turn, antigravity_login._Turn)
        with startup_turn(self.home) as turn:
            self.assertIsInstance(turn, antigravity_login._NoTurn)

    def test_a_watched_process_keeps_the_turn_until_it_ends(self):
        process = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(0.6)"])
        self.addCleanup(process.wait)
        began = time.monotonic()
        with startup_turn(self.home) as turn:
            turn.watch(process)
        with startup_turn(self.home):  # waits for the process, then finds the start recent
            waited = time.monotonic() - began
        self.assertGreaterEqual(waited, 0.4)
        self.assertLess(waited, antigravity_login.STARTUP_HOLD)

    def test_the_hold_never_exceeds_its_limit(self):
        process = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"])
        self.addCleanup(process.wait)
        self.addCleanup(process.kill)
        with patch.object(antigravity_login, "STARTUP_HOLD", 0.5):
            began = time.monotonic()
            with startup_turn(self.home) as turn:
                turn.watch(process)
            with startup_turn(self.home):
                waited = time.monotonic() - began
        self.assertGreaterEqual(waited, 0.4)
        self.assertLess(waited, 5)

    def test_a_stuck_holder_never_blocks_a_launch_for_long(self):
        import fcntl
        self.lock.parent.mkdir(parents=True, exist_ok=True)
        holder = os.open(self.lock, os.O_RDWR | os.O_CREAT, 0o600)
        self.addCleanup(os.close, holder)
        fcntl.flock(holder, fcntl.LOCK_EX)
        with patch.object(antigravity_login, "STARTUP_WAIT", 0.3):
            began = time.monotonic()
            with startup_turn(self.home) as turn:
                self.assertIsInstance(turn, antigravity_login._NoTurn)
            self.assertLess(time.monotonic() - began, 2)

    def test_without_a_shared_keychain_nobody_waits(self):
        bare = self.root / "bare-home"
        bare.mkdir()
        with startup_turn(bare) as turn:
            self.assertIsInstance(turn, antigravity_login._NoTurn)
        self.assertFalse((bare / "Library").exists())

    def test_concurrent_reports_start_one_after_the_other_when_the_login_may_renew(self):
        (self.home / ".gemini/antigravity-cli").mkdir(parents=True)
        keychain = self.root / "agy-login"
        keychain.write_text(json.dumps({"refresh_token": "signed-in"}))
        cli = self.root / "bin/agy"
        cli.parent.mkdir()
        cli.write_text(f"#!{sys.executable}\n{FALLBACK_CLI}")
        cli.chmod(0o755)
        log = self.root / "starts.log"
        results = []
        with patch.dict(os.environ, {"HOME": str(self.home), "FIXTURE_KEYCHAIN": str(keychain),
                                     "FIXTURE_LOG": str(log), "FIXTURE_SECONDS": "0.5"}), \
                patch("engine.providers.resolve_binary", return_value=str(cli)):
            threads = [threading.Thread(target=lambda: results.append(antigravity._probe(["models"])))
                       for _ in range(3)]
            for thread in threads:
                thread.start()
            for thread in threads:
                thread.join(30)
        self.assertEqual([p.returncode for p in results], [0, 0, 0])
        events = sorted((float(at), kind) for kind, at, _pid in (line.split() for line in log.read_text().splitlines()))
        # The first report ends before any other starts; the other two overlap.
        first_end = next(at for at, kind in events if kind == "end")
        later_starts = [at for at, kind in events if kind == "start"][1:]
        self.assertTrue(all(at >= first_end - 0.01 for at in later_starts), events)
        self.assertLess(abs(later_starts[0] - later_starts[1]), 0.4, events)


if __name__ == "__main__":
    unittest.main()
