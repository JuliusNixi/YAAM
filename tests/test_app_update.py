"""Offline installer tests. No real app, privilege request or restart."""
import hashlib
import io
import json
from pathlib import Path
import plistlib
import struct
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

from engine import app_update as update


class InstallerTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.bundle = self.root / "Test copy.app"
        self.exe = self.bundle / "Contents/MacOS/YAAM"
        self.stage = self.root / ".yaam-update-123456"
        self.asset = self.root / "yaam-update-123456/YAAM-1.10.0-macOS-arm64.dmg"
        self.asset.parent.mkdir()
        self.asset.write_bytes(b"fixture")
        self.digest = hashlib.sha256(self.asset.read_bytes()).hexdigest()

    def test_mac_identity_version_architecture_and_signature_must_match(self):
        self.exe.parent.mkdir(parents=True)
        self.exe.write_bytes(struct.pack("<II", 0xFEEDFACF, 0x0100000C))
        info = self.bundle / "Contents/Info.plist"
        info.write_bytes(plistlib.dumps(dict(CFBundleIdentifier="com.YAAM.app", CFBundleExecutable="YAAM",
                                             CFBundleShortVersionString="1.10.0", CFBundleVersion="1.10.0")))
        manifest = self.bundle / "Contents/Resources/app/package.json"
        manifest.parent.mkdir(parents=True)
        manifest.write_text(json.dumps(dict(name="YAAM", version="1.10.0", yaamBundledRuntime=True)))
        with patch.object(update.subprocess, "run") as run:
            update.verify_mac(self.bundle, "1.10.0", "arm64")
            self.assertEqual(run.call_args.args[0], ["/usr/bin/codesign", "--verify", "--deep", "--strict", self.bundle])
            self.assertTrue(run.call_args.kwargs["check"])
            for version, arch in (("1.9.9", "arm64"), ("1.10.0", "x64")):
                with self.assertRaises(ValueError):
                    update.verify_mac(self.bundle, version, arch)
            manifest.write_text('{"name":"unrelated"}')
            with self.assertRaises(ValueError):
                update.verify_mac(self.bundle, "1.10.0", "arm64")
            run.assert_called_once()

    @unittest.skipUnless(sys.platform == "darwin", "requires Darwin renamex_np")
    def test_atomic_exchange_and_reverse_preserve_both_directories(self):
        self.bundle.mkdir()
        target = self.stage / "YAAM.app"
        target.mkdir(parents=True)
        (self.bundle / "previous").touch()
        (target / "new").touch()
        update.swap_mac(self.bundle, target)
        self.assertTrue((self.bundle / "new").exists() and (target / "previous").exists())
        update.swap_mac(self.bundle, target)
        self.assertTrue((self.bundle / "previous").exists() and (target / "new").exists())

    def test_mac_failed_launch_reverses_exchange_and_reopens_original(self):
        self.stage.mkdir()
        with (patch.object(update.sys, "platform", "darwin"), patch.object(update.psutil, "Process") as parent,
              patch.object(update.sys, "stdin", io.StringIO("install\n")), patch.object(update.sys, "stdout", io.StringIO()),
              patch.object(update, "other_instance", return_value=False), patch.object(update, "swap_mac") as swap,
              patch.object(update.time, "sleep"), patch.object(update, "relaunch") as launch):
            launch.return_value.poll.return_value = 1
            update.apply(101, self.exe, self.asset, "1.10.0", self.digest, "profile", self.stage)
            parent.return_value.wait.assert_called_once()
            self.assertEqual(swap.call_count, 2)
            self.assertEqual(swap.call_args_list[0], swap.call_args_list[1])
            self.assertEqual(launch.call_args.args, (self.exe, "profile", "install"))
        self.assertFalse(self.asset.exists() or self.stage.exists())

    def test_linux_package_fields_and_integrity_checked_before_authorization(self):
        with patch.object(update.subprocess, "check_output", return_value="yaam\n1.10.0\namd64\n"):
            update.verify_linux(self.asset, "1.10.0", "x64")
            for version, arch in (("1.9.9", "x64"), ("1.10.0", "arm64")):
                with self.assertRaises(ValueError):
                    update.verify_linux(self.asset, version, arch)
        with patch.object(update.subprocess, "run") as run:
            self.assertEqual(update.install_linux(self.asset, "a" * 64), "install")
            run.assert_not_called()
            for code, result in [(126, "cancelled"), (127, "install"), (100, "install"), (0, "")]:
                run.return_value.returncode = code
                self.assertEqual(update.install_linux(self.asset, self.digest), result)
            command = run.call_args.args[0]
            self.assertEqual(command[:3], ["/usr/bin/pkexec", "--disable-internal-agent", "/usr/bin/apt-get"])
            self.assertIn("--no-remove", command)
            self.assertEqual(command[-2:], ["install", self.asset])

    def test_installer_needs_explicit_handoff_and_refuses_a_second_instance(self):
        with (patch.object(update.sys, "platform", "linux"), patch.object(update.psutil, "Process") as parent,
              patch.object(update.sys, "stdout", io.StringIO()), patch.object(update, "other_instance", return_value=True),
              patch.object(update, "install_linux") as install, patch.object(update, "relaunch") as launch):
            for command in ["", "install\n"]:
                with patch.object(update.sys, "stdin", io.StringIO(command)):
                    update.apply(101, self.exe, self.asset, "1.10.0", self.digest, "profile", None)
                if not command:
                    parent.return_value.wait.assert_not_called()
                    launch.assert_not_called()
                    self.assertTrue(self.asset.exists())
            install.assert_not_called()
            launch.assert_called_once_with(self.exe, "profile", "busy")
        self.assertFalse(self.asset.exists())

    def test_different_installs_and_chromium_helpers_are_not_other_main_processes(self):
        rows = [Mock(pid=1, info={"exe": str(self.exe)}), Mock(pid=2, info={"exe": str(self.exe)}),
                Mock(pid=3, info={"exe": str(self.root / "another YAAM")})]
        rows[1].cmdline.return_value = [str(self.exe), "--type=renderer"]
        with patch.object(update.psutil, "process_iter", return_value=rows):
            self.assertFalse(update.other_instance(self.exe, 1))
            rows[1].cmdline.return_value = [str(self.exe)]
            self.assertTrue(update.other_instance(self.exe, 1))


if __name__ == "__main__":
    unittest.main()
