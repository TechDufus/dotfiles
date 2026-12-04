import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "check-reviewed-through.py"


class ReviewedThrough(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.baseline = self.root / "reviewed-through"
        self.script = self.root / SCRIPT.name
        shutil.copyfile(SCRIPT, self.script)
        self.env = {
            "PATH": os.environ["PATH"],
            "HOME": directory.name,
            "GIT_CONFIG_GLOBAL": os.devnull,
            "GIT_CONFIG_NOSYSTEM": "1",
        }
        self.git("init", "--quiet")

    def git(self, *args):
        subprocess.run(["git", *args], cwd=self.root, env=self.env, check=True, capture_output=True)

    def check_baseline(self):
        return subprocess.run([sys.executable, self.script], cwd=self.root, env=self.env, capture_output=True)

    def assert_invalid(self):
        result = self.check_baseline()
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stdout, b"")
        self.assertIn(b"reviewed-through", result.stderr)

    def test_tracked_semver_printed_exactly(self):
        for version in (b"17.4.0\n", b"0.1.2-rc.0+build.001\n"):
            with self.subTest(version=version):
                self.baseline.write_bytes(version)
                self.git("add", "reviewed-through")
                result = self.check_baseline()
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stdout, version)

    def test_bad_format_never_emits_a_baseline(self):
        for invalid in (b"01.2.3\n", b"1.2\n", b"1.2.3-01\n", b"1.2.3", b"1.2.3\r\n", b"1.2.3\n\n"):
            with self.subTest(invalid=invalid):
                self.baseline.write_bytes(invalid)
                self.git("add", "reviewed-through")
                self.assert_invalid()

    def test_missing_untracked_or_symlinked_baseline_is_not_accepted(self):
        self.assert_invalid()
        self.baseline.write_bytes(b"1.2.3\n")
        self.assert_invalid()
        valid = self.root / "valid"
        self.baseline.rename(valid)
        self.baseline.symlink_to(valid.name)
        self.git("add", "reviewed-through")
        self.assert_invalid()


if __name__ == "__main__":
    unittest.main()
