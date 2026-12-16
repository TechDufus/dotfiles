#!/usr/bin/env python3
"""Exercise the shipped migration, identity helper, and actual Git; all identities are fixture-only."""

import contextlib
import io
import os
from pathlib import Path
import runpy
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest import mock


MODULE = Path(__file__).resolve().parents[1]
SECRETS_BOOTSTRAP = MODULE.parent / "secrets/bootstrap.sh"
GIT = shutil.which("git")
# Historical native-mise output, not imported from the migration implementation.
OLD_COMMON = """# >>> mise:dotfiles >>> managed by mise — do not edit between markers
[include]
\tpath = ~/.config/git/dotfiles.gitconfig
\tpath = ~/.config/git/identity.gitconfig
# <<< mise:dotfiles <<<
"""
OLD_MAC = """# >>> mise:dotfiles-macos >>> managed by mise — do not edit between markers
[include]
\tpath = ~/.config/git/dotfiles-macos.gitconfig
# <<< mise:dotfiles-macos <<<
"""
OLD_COMBINED = """# >>> mise:dotfiles >>> managed by mise — do not edit between markers
[include]
\tpath = ~/.config/git/dotfiles.gitconfig
\tpath = ~/.config/git/identity.gitconfig
[include]
\tpath = ~/.config/git/dotfiles-macos.gitconfig
# <<< mise:dotfiles <<<
"""


def identity_block(email, key):
    return (
        "[user]\n\temail = " + email + "\n\tsigningkey = ~/.ssh/" + key + "\n"
        "[gpg]\n\tformat = ssh\n[commit]\n\tgpgsign = true\n"
        "[tag]\n\tgpgsign = true\n[gpg \"ssh\"]\n"
        "\tallowedSignersFile = ~/.config/git/allowed_signers\n"
    )


class GitGlobalConsumption(unittest.TestCase):
    def setUp(self):
        if GIT is None:
            self.fail("real Git is required by the Git module test gate")
        self.temp = tempfile.TemporaryDirectory(prefix="dotfiles-git-")
        self.addCleanup(self.temp.cleanup)
        # macOS TMPDIR is a /var -> /private/var alias; a real HOME is canonical.
        self.home = Path(self.temp.name).resolve(strict=True) / "home"
        self.home.mkdir(mode=0o700)
        self.config = self.home / ".gitconfig"
        self.git_dir = self.home / ".config/git"
        self.git_dir.mkdir(parents=True)
        self.xdg_config = self.git_dir / "config"
        self.legacy_identity = self.git_dir / "identity.gitconfig"
        # Never inherit the caller's Git injection, home, XDG files or repository.
        self.env = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}
        self.env.update(HOME=str(self.home), XDG_CONFIG_HOME=str(self.home / ".config"),
                        GIT_CONFIG_NOSYSTEM="1", GIT_TERMINAL_PROMPT="0")
        self.repo = self.home / "consumer"
        self.git("init", "--quiet", str(self.repo), cwd=self.home)

    def git(self, *args, cwd=None):
        result = subprocess.run([GIT, *args], env=self.env, cwd=cwd or self.repo,
                                text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.assertEqual(result.returncode, 0, "fixture Git command failed: " + result.stderr)
        return result.stdout.rstrip("\n")

    def apply(self, warning=False):
        result = subprocess.run([sys.executable, str(MODULE / "bootstrap.py")],
                                env=self.env, cwd=self.home, text=True,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.assertEqual(result.returncode, 0, "migration must fail soft")
        self.assertEqual(result.stdout, "", "migration must not expose config values")
        if warning:
            self.assertIn("git:", result.stderr)
            self.assertIn("skipped", result.stderr)
        else:
            self.assertEqual(result.stderr, "")
        return result

    def set_identity(self, content, expect_ok=True):
        result = subprocess.run([sys.executable, str(MODULE / "bootstrap.py"), "--set-identity"],
                                env=self.env, cwd=self.home, input=content, text=True,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.assertEqual(result.stdout, "", "identity update must not expose config values")
        if expect_ok:
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(result.stderr, "")
        else:
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("git:", result.stderr)
            self.assertIn("skipped", result.stderr)
        return result

    def get_identity_email(self):
        result = subprocess.run([sys.executable, str(MODULE / "bootstrap.py"), "--get-identity-email"],
                                env=self.env, cwd=self.home, text=True,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.assertEqual(result.returncode, 0)
        return result.stdout.strip()

    def write_legacy_identity(self, email, key):
        self.legacy_identity.write_text(identity_block(email, key))

    def assert_managed(self, email="first@example.invalid", key="first.pub"):
        expected = {
            "user.name": "TechDufus", "init.defaultBranch": "main", "pull.ff": "only",
            "user.email": email, "user.signingkey": "~/.ssh/" + key,
            "gpg.format": "ssh", "commit.gpgsign": "true", "tag.gpgsign": "true",
            "gpg.ssh.allowedSignersFile": "~/.config/git/allowed_signers",
        }
        if sys.platform == "darwin":
            expected["core.pager"] = "delta"
            expected["merge.conflictStyle"] = "zdiff3"
        for name, value in expected.items():
            with self.subTest(setting=name):
                self.assertEqual(self.git("config", "--get", name), value)
        # Identity must load once from ~/.gitconfig, never from legacy includes.
        origins = self.git("config", "--show-origin", "--get-all", "user.email").splitlines()
        self.assertEqual(sum("identity.gitconfig" in line for line in origins), 0)
        self.assertTrue(any(str(self.config) in line and email in line for line in origins))
        includes = subprocess.run(
            [GIT, "config", "--no-includes", "--file", str(self.config), "--get-regexp", r"^include\.path$"],
            env=self.env, cwd=self.repo, text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        )
        self.assertEqual(includes.stdout, "")

    def test_fresh_home_rotation_and_repository_override(self):
        self.apply()
        self.assertEqual(stat.S_IMODE(self.config.stat().st_mode), 0o600)
        self.assertEqual(self.git("config", "--get", "user.name"), "TechDufus")
        self.assertEqual(self.git("config", "--get", "init.defaultBranch"), "main")
        self.set_identity(identity_block("first@example.invalid", "first.pub"))
        self.assert_managed()
        self.assertEqual(self.get_identity_email(), "first@example.invalid")
        before = self.config.read_bytes()
        inode = self.config.stat().st_ino
        self.apply()
        self.set_identity(identity_block("first@example.invalid", "first.pub"))
        self.assertEqual(self.config.read_bytes(), before)
        self.assertEqual(self.config.stat().st_ino, inode, "unchanged application should not rewrite globals")
        self.set_identity(identity_block("rotated@example.invalid", "rotated.pub"))
        self.assert_managed("rotated@example.invalid", "rotated.pub")
        self.assertEqual(self.get_identity_email(), "rotated@example.invalid")
        after_rotate = self.config.read_bytes()
        rotated_inode = self.config.stat().st_ino
        self.apply()
        self.assertEqual(self.config.read_bytes(), after_rotate)
        self.assertEqual(self.config.stat().st_ino, rotated_inode)
        self.git("config", "--local", "user.email", "repository@example.invalid")
        self.git("config", "--local", "commit.gpgsign", "false")
        self.assertEqual(self.git("config", "--get", "user.email"), "repository@example.invalid")
        self.assertEqual(self.git("config", "--type=bool", "--get", "commit.gpgsign"), "false")

    def test_legacy_globals_preserve_bytes_and_win_after_later_user_edits(self):
        self.write_legacy_identity("first@example.invalid", "first.pub")
        unrelated_xdg = b"# keep XDG bytes\n[fixture]\n\txdg = retained\n"
        self.xdg_config.write_bytes(unrelated_xdg + OLD_COMMON.encode() + OLD_MAC.encode())
        historical = (
            b"# historical globals remain exactly here\n[fixture]\n\ttraditional = retained\n"
            b"[user]\n\tname = Previous Name\n\temail = previous@example.invalid\n"
            b"\tsigningkey = previous-key\n[gpg]\n\tformat = openpgp\n"
            b"[commit]\n\tgpgsign = false\n[tag]\n\tgpgsign = false\n"
            b"[gpg \"ssh\"]\n\tallowedSignersFile = previous-signers\n"
            b"[init]\n\tdefaultBranch = historical"
        )
        self.config.write_bytes(historical)
        self.config.chmod(0o640)
        self.apply()
        self.assert_managed()
        self.assertTrue(self.config.read_bytes().startswith(historical + b"\n"))
        self.assertEqual(self.xdg_config.read_bytes(), unrelated_xdg)
        self.assertEqual(self.git("config", "--get", "fixture.xdg"), "retained")
        self.assertEqual(self.git("config", "--get", "fixture.traditional"), "retained")
        self.assertEqual(stat.S_IMODE(self.config.stat().st_mode), 0o640)
        once = self.config.read_bytes()
        self.apply()
        self.assertEqual(self.config.read_bytes(), once)
        # Git/appended user config can move the managed blocks away from EOF.
        # Reapply must restore managed precedence, not merely replace them in place.
        tail = b"[user]\n\temail = later@example.invalid\n"
        with self.config.open("ab") as stream:
            stream.write(tail)
        self.apply()
        self.assert_managed()
        self.assertIn(tail, self.config.read_bytes())
        self.assertTrue(self.xdg_config.exists(), "migration never deletes a global file")

    def test_existing_in_gitconfig_legacy_include_block_migrates_in_place(self):
        self.write_legacy_identity("first@example.invalid", "first.pub")
        prefix = b"[fixture]\n\ttraditional = retained\n"
        legacy = OLD_COMBINED if sys.platform == "darwin" else OLD_COMMON
        self.config.write_bytes(prefix + legacy.encode())
        self.apply()
        self.assert_managed()
        self.assertTrue(self.config.read_bytes().startswith(prefix))
        # Removing the legacy files afterward must not break Git.
        self.legacy_identity.unlink()
        self.assert_managed()

    def test_alternate_xdg_root_is_cleaned_without_wholesale_deletion(self):
        self.write_legacy_identity("first@example.invalid", "first.pub")
        alternate = self.home / "xdg/git/config"
        alternate.parent.mkdir(parents=True)
        alternate.write_text("# preserve alternate root\n" + OLD_COMMON)
        self.env["XDG_CONFIG_HOME"] = str(self.home / "xdg")
        self.xdg_config.write_text(OLD_COMMON)
        self.apply()
        self.assert_managed()
        self.assertEqual(alternate.read_text(), "# preserve alternate root\n")
        self.assertEqual(self.xdg_config.read_bytes(), b"")

    def test_customized_or_damaged_legacy_block_aborts_before_any_write(self):
        self.config.write_text("[fixture]\n\ttraditional = retained\n")
        for content in (OLD_COMMON.replace("identity.gitconfig", "custom.gitconfig"),
                        OLD_COMMON + OLD_COMMON,
                        OLD_COMMON.split("# <<<")[0]):
            with self.subTest(location="xdg", content=content):
                self.xdg_config.write_text(content)
                original = self.config.read_bytes()
                self.apply(warning=True)
                self.assertEqual(self.config.read_bytes(), original)
                self.assertEqual(self.xdg_config.read_text(), content)
        self.xdg_config.unlink()
        for content in (OLD_COMMON.replace("identity.gitconfig", "custom.gitconfig"),
                        OLD_COMMON + OLD_COMMON,
                        OLD_COMMON.split("# <<<")[0]):
            with self.subTest(location="gitconfig", content=content):
                self.config.write_text(content)
                self.apply(warning=True)
                self.assertEqual(self.config.read_text(), content)

    def test_symlink_file_or_parent_never_mutates_link_destination(self):
        other = Path(self.temp.name) / "unmanaged"
        other.write_text("[fixture]\n\tunmanaged = retained\n")
        self.config.symlink_to(other)
        self.apply(warning=True)
        self.set_identity(identity_block("first@example.invalid", "first.pub"), expect_ok=False)
        self.assertTrue(self.config.is_symlink())
        self.assertEqual(other.read_text(), "[fixture]\n\tunmanaged = retained\n")
        self.config.unlink()
        moved = self.home / "linked-config"
        (self.home / ".config").rename(moved)
        (self.home / ".config").symlink_to(moved, target_is_directory=True)
        (moved / "git/config").write_text(OLD_COMMON)
        self.apply(warning=True)
        self.assertFalse(self.config.exists())
        self.assertEqual((moved / "git/config").read_text(), OLD_COMMON)

    def test_existing_lock_or_readonly_global_preserves_both_globals(self):
        self.xdg_config.write_text(OLD_COMMON)
        self.config.write_text("# keep me\n")
        lock = self.home / ".gitconfig.lock"
        lock.write_text("another writer owns this lock\n")
        self.apply(warning=True)
        self.set_identity(identity_block("first@example.invalid", "first.pub"), expect_ok=False)
        self.assertEqual(lock.read_text(), "another writer owns this lock\n")
        self.assertEqual(self.xdg_config.read_text(), OLD_COMMON)
        lock.unlink()
        self.config.chmod(0o400)
        self.apply(warning=True)
        self.set_identity(identity_block("first@example.invalid", "first.pub"), expect_ok=False)
        self.assertEqual(stat.S_IMODE(self.config.stat().st_mode), 0o400)
        self.assertEqual(self.config.read_text(), "# keep me\n")
        self.assertEqual(self.xdg_config.read_text(), OLD_COMMON)

    def test_interrupted_cleanup_keeps_signing_policy_and_rerun_finishes(self):
        self.write_legacy_identity("first@example.invalid", "first.pub")
        unrelated = b"# retain traditional globals\n[fixture]\n\ttraditional = retained\n"
        xdg = "# retain XDG globals\n" + OLD_COMMON
        self.config.write_bytes(unrelated)
        self.xdg_config.write_text(xdg)
        self.assertEqual(self.git("config", "--type=bool", "--get", "commit.gpgsign"), "true")
        namespace = runpy.run_path(str(MODULE / "bootstrap.py"))
        real_replace = os.replace
        replacements = 0

        def interrupt_second_replace(source, destination):
            nonlocal replacements
            replacements += 1
            if replacements == 2:
                raise OSError("fixture interruption during obsolete block cleanup")
            return real_replace(source, destination)

        warning = io.StringIO()
        with mock.patch.dict(os.environ, self.env, clear=True), \
                mock.patch("os.replace", side_effect=interrupt_second_replace), \
                contextlib.redirect_stderr(warning):
            self.assertEqual(namespace["main"]([]), 0)
        self.assertEqual(replacements, 2, "fixture must reach the second replacement")
        self.assertIn("skipped remaining changes", warning.getvalue())
        self.assertEqual(self.git("config", "--type=bool", "--get", "commit.gpgsign"), "true")
        self.assertEqual(self.git("config", "--type=bool", "--get", "tag.gpgsign"), "true")
        self.assertTrue(self.config.read_bytes().startswith(unrelated))
        self.assertEqual(self.xdg_config.read_text(), xdg)
        self.assertFalse(self.config.with_name(".gitconfig.lock").exists())
        self.assertFalse(self.xdg_config.with_name("config.lock").exists())
        self.apply()
        self.assert_managed()
        self.assertTrue(self.config.read_bytes().startswith(unrelated))
        self.assertEqual(self.xdg_config.read_text(), "# retain XDG globals\n")

    def test_unmanaged_duplicate_include_aborts_without_deleting_user_content(self):
        original = "[include]\n\tpath = ~/.config/git/identity.gitconfig\n"
        self.config.write_text(original)
        self.xdg_config.write_text(OLD_COMMON)
        self.apply(warning=True)
        self.assertEqual(self.config.read_text(), original)
        self.assertEqual(self.xdg_config.read_text(), OLD_COMMON)

    def test_invalid_global_config_is_not_overwritten(self):
        original = "[unterminated\n"
        self.config.write_text(original)
        self.xdg_config.write_text(OLD_COMMON)
        self.apply(warning=True)
        self.set_identity(identity_block("first@example.invalid", "first.pub"), expect_ok=False)
        self.assertEqual(self.config.read_text(), original)
        self.assertEqual(self.xdg_config.read_text(), OLD_COMMON)

    def test_redirected_global_path_is_not_touched(self):
        redirected = self.home / "intentional-global"
        redirected.write_text("[user]\n\temail = intentional@example.invalid\n")
        self.env["GIT_CONFIG_GLOBAL"] = str(redirected)
        self.apply(warning=True)
        self.set_identity(identity_block("first@example.invalid", "first.pub"), expect_ok=False)
        self.assertFalse(self.config.exists())
        self.assertEqual(redirected.read_text(), "[user]\n\temail = intentional@example.invalid\n")

    def test_secrets_bootstrap_writes_identity_inline_without_1password(self):
        ssh_dir = self.home / ".ssh"
        ssh_dir.mkdir(mode=0o700)
        (ssh_dir / "id_ed25519.pub").write_text("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA fixture\n")
        (self.git_dir / "allowed_signers").write_text("first@example.invalid ssh-ed25519 AAAA\n")
        self.config.write_text("[user]\n\temail = local@example.invalid\n")
        self.apply()
        # Run bootstrap:secrets with PATH hiding op and jj so it exercises the offline path.
        bin_dir = self.home / "fake-bin"
        bin_dir.mkdir()
        for tool in ("bash", "python3", "git", "mkdir", "printf", "cat", "chmod", "cmp", "mv", "rm", "mktemp", "uname", "dirname"):
            found = shutil.which(tool)
            if found:
                target = bin_dir / tool
                if not target.exists():
                    target.symlink_to(found)
        secrets_env = dict(self.env)
        secrets_env["PATH"] = str(bin_dir)
        result = subprocess.run(["bash", str(SECRETS_BOOTSTRAP)], env=secrets_env, cwd=self.home,
                                text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(self.legacy_identity.exists(), "secrets must write inline to ~/.gitconfig, not identity.gitconfig")
        self.assert_managed("local@example.invalid", "id_ed25519.pub")
        inode = self.config.stat().st_ino
        repeat = subprocess.run(["bash", str(SECRETS_BOOTSTRAP)], env=secrets_env, cwd=self.home,
                                text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.assertEqual(repeat.returncode, 0, repeat.stderr)
        self.assertEqual(self.config.stat().st_ino, inode, "unchanged secrets run must not rewrite ~/.gitconfig")

    def test_git_config_global_user_email_survives_reapply_without_identity_block(self):
        self.apply()
        # Without a git-identity block yet, `git config --global user.email` edits
        # the [user] section inside the inline dotfiles block; reapply must promote it.
        self.git("config", "--global", "user.email", "fork@example.invalid")
        self.apply()
        self.assertEqual(self.git("config", "--get", "user.email"), "fork@example.invalid")
        self.assertEqual(self.get_identity_email(), "fork@example.invalid")
        inode = self.config.stat().st_ino
        self.apply()
        self.assertEqual(self.config.stat().st_ino, inode, "promoted identity must stabilize on reapply")


if __name__ == "__main__":
    unittest.main()
