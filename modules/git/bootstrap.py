#!/usr/bin/env python3
"""Inline managed Git settings as owned blocks in ~/.gitconfig without taking over the file."""

import argparse
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys


MODULE_DIR = Path(__file__).resolve().parent
DOTFILES_ID = "dotfiles"
IDENTITY_ID = "git-identity"

LEGACY_COMMON = (
    b"[include]\n"
    b"\tpath = ~/.config/git/dotfiles.gitconfig\n"
    b"\tpath = ~/.config/git/identity.gitconfig\n"
)
LEGACY_MAC = b"[include]\n\tpath = ~/.config/git/dotfiles-macos.gitconfig\n"


class UnsafeMigration(Exception):
    pass


def start_marker(identifier):
    return ("# >>> mise:" + identifier + " >>> managed by mise — do not edit between markers\n").encode()


def end_marker(identifier):
    return ("# <<< mise:" + identifier + " <<<\n").encode()


def block(identifier, content):
    # Match native mise's block markers.
    if content and not content.endswith(b"\n"):
        content += b"\n"
    return start_marker(identifier) + content + end_marker(identifier)


def remove_exact_block(data, identifier, contents):
    """Only retire a byte-exact block we shipped, never a customized lookalike."""
    starts = ("mise:" + identifier + " >>>").encode()
    ends = ("mise:" + identifier + " <<<").encode()
    if starts not in data and ends not in data:
        return data
    if data.count(starts) != 1 or data.count(ends) != 1:
        raise UnsafeMigration("ambiguous managed block markers")
    for content in contents:
        owned = block(identifier, content)
        offset = data.find(owned)
        if offset >= 0 and (offset == 0 or data[offset - 1 : offset] == b"\n"):
            return data[:offset] + data[offset + len(owned) :]
    raise UnsafeMigration("customized or damaged managed block; review it manually")


def extract_owned_block(data, identifier):
    """Extract a single well-formed owned block from ~/.gitconfig, or return (data, None)."""
    starts = ("mise:" + identifier + " >>>").encode()
    ends = ("mise:" + identifier + " <<<").encode()
    if starts not in data and ends not in data:
        return data, None
    if data.count(starts) != 1 or data.count(ends) != 1:
        raise UnsafeMigration("ambiguous managed block markers")
    start = start_marker(identifier)
    end = end_marker(identifier)
    start_off = data.find(start)
    if start_off < 0 or (start_off > 0 and data[start_off - 1 : start_off] != b"\n"):
        raise UnsafeMigration("customized or damaged managed block; review it manually")
    body_start = start_off + len(start)
    end_off = data.find(end, body_start)
    if end_off < 0 or (end_off > body_start and data[end_off - 1 : end_off] != b"\n"):
        raise UnsafeMigration("customized or damaged managed block; review it manually")
    body = data[body_start:end_off]
    return data[:start_off] + data[end_off + len(end) :], body


def load_managed_dotfiles():
    """Read tracked Git config sources shipped next to this script."""
    sources = [MODULE_DIR / "dotfiles.gitconfig"]
    if sys.platform == "darwin":
        sources.append(MODULE_DIR / "dotfiles-macos.gitconfig")
    parts = []
    for source in sources:
        content = source.read_bytes()
        if content and not content.endswith(b"\n"):
            content += b"\n"
        parts.append(content)
    return b"".join(parts)


def fingerprint(info):
    return (info.st_dev, info.st_ino, info.st_mode, info.st_uid, info.st_nlink,
            info.st_size, info.st_mtime_ns, info.st_ctime_ns)


def safe_parent(path, home):
    try:
        relative = path.parent.relative_to(home)
    except ValueError:
        raise UnsafeMigration("global config path is outside HOME") from None
    parent = home
    for part in (None, *relative.parts):
        if part is not None:
            parent = parent / part
        info = parent.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid():
            raise UnsafeMigration("global config parent is linked or not user-owned")
        if info.st_mode & 0o022:
            raise UnsafeMigration("global config parent is writable by another account")


def read_config(path, home):
    safe_parent(path, home)
    try:
        info = path.lstat()
    except FileNotFoundError:
        return None, b""
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_nlink != 1:
        raise UnsafeMigration("global config is linked, shared, or not user-owned")
    if info.st_mode & 0o022 or not info.st_mode & 0o200:
        raise UnsafeMigration("global config permissions are unsafe or read-only")
    # Do not print Git configuration, even when it cannot be migrated.
    with path.open("rb") as stream:
        if fingerprint(os.fstat(stream.fileno())) != fingerprint(info):
            raise UnsafeMigration("global config changed while opening it")
        data = stream.read()
    return info, data


def read_legacy_identity(path, home):
    """Safely read an existing ~/.config/git/identity.gitconfig during one-time migration."""
    if not os.path.lexists(path):
        return None
    _, data = read_config(path, home)
    if not data.strip():
        return None
    if b"mise:" in data and (b">>>" in data or b"<<<" in data):
        raise UnsafeMigration("legacy identity file contains managed block markers")
    return data


def unchanged(path, info):
    try:
        current = path.lstat()
    except FileNotFoundError:
        return info is None
    return info is not None and fingerprint(current) == fingerprint(info)


def read_email_from_bytes(config_bytes):
    if not config_bytes:
        return ""
    result = subprocess.run(
        ["git", "config", "--no-includes", "--file", "-", "--get", "user.email"],
        input=config_bytes, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=False,
    )
    if result.returncode == 0:
        return os.fsdecode(result.stdout).strip()
    return ""


def validate_git_syntax(lock_path):
    result = subprocess.run(
        ["git", "config", "--no-includes", "--file", str(lock_path), "--list"],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False,
    )
    if result.returncode:
        raise UnsafeMigration("global config syntax is invalid")


def check_managed_includes(path, lock, home, expected):
    # Ask Git to parse only include paths, never print or enumerate private keys.
    result = subprocess.run(
        ["git", "config", "--no-includes", "--null", "--file", str(lock),
         "--get-regexp", r"^(include|includeif\..*)\.path$"],
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=False,
    )
    if result.returncode not in (0, 1):
        raise UnsafeMigration("global config includes could not be parsed")
    managed = {
        (home / ".config/git" / name).resolve()
        for name in ("dotfiles.gitconfig", "identity.gitconfig", "dotfiles-macos.gitconfig")
    }
    matches = 0
    for record in result.stdout.split(b"\0"):
        if not record:
            continue
        value = Path(os.path.expanduser(os.fsdecode(record.partition(b"\n")[2])))
        if not value.is_absolute():
            value = path.parent / value
        if value.resolve() in managed:
            matches += 1
    if matches != expected:
        raise UnsafeMigration("an unmanaged include also loads managed Git settings; review it manually")


def require_standard_env():
    if os.environ.get("GIT_CONFIG_GLOBAL") is not None:
        raise UnsafeMigration("GIT_CONFIG_GLOBAL redirects Git; unset it to migrate standard globals")
    if not os.environ.get("HOME") or not Path(os.environ["HOME"]).is_absolute():
        raise UnsafeMigration("HOME must be an absolute directory")
    if shutil.which("git") is None:
        raise UnsafeMigration("Git is unavailable")
    return Path(os.environ["HOME"]).resolve(strict=True)


def append_block(base, identifier, content):
    if base and not base.endswith(b"\n"):
        base += b"\n"
    return base + block(identifier, content)


def migrate():
    home = require_standard_env()
    target = home / ".gitconfig"
    xdg = Path(os.environ.get("XDG_CONFIG_HOME") or str(home / ".config"))
    if not xdg.is_absolute():
        raise UnsafeMigration("XDG_CONFIG_HOME must be absolute")
    legacy_paths = list(dict.fromkeys([home / ".config/git/config", xdg / "git/config"]))
    desired = load_managed_dotfiles()
    snapshots = {}
    updates = {}
    for path in [*legacy_paths, target]:
        # Missing legacy directories need no creation or mutation. A dangling link
        # still reaches the safety checks instead of being mistaken for absence.
        if path != target and not os.path.lexists(path):
            continue
        info, original = read_config(path, home)
        snapshots[path] = (info, original)
        if path == target:
            cleaned, old_dotfiles = extract_owned_block(original, DOTFILES_ID)
            if (
                old_dotfiles is not None
                and b"[include" in old_dotfiles.lower()
                and old_dotfiles not in (LEGACY_COMMON, LEGACY_COMMON + LEGACY_MAC)
            ):
                raise UnsafeMigration("customized or damaged managed block; review it manually")
            cleaned = remove_exact_block(cleaned, "dotfiles-macos", [LEGACY_MAC])
            cleaned, existing_identity = extract_owned_block(cleaned, IDENTITY_ID)
            if existing_identity is None:
                existing_identity = read_legacy_identity(home / ".config/git/identity.gitconfig", home)
            if not read_email_from_bytes(existing_identity) and old_dotfiles:
                stray_email = read_email_from_bytes(old_dotfiles)
                if stray_email:
                    email_section = f"[user]\n\temail = {stray_email}\n".encode()
                    if existing_identity and existing_identity.strip():
                        if not existing_identity.endswith(b"\n"):
                            existing_identity += b"\n"
                        existing_identity += email_section
                    else:
                        existing_identity = email_section
            cleaned = append_block(cleaned, DOTFILES_ID, desired)
            if existing_identity is not None and existing_identity.strip():
                cleaned = append_block(cleaned, IDENTITY_ID, existing_identity)
        else:
            cleaned = remove_exact_block(original, DOTFILES_ID, [LEGACY_COMMON, LEGACY_COMMON + LEGACY_MAC])
            cleaned = remove_exact_block(cleaned, "dotfiles-macos", [LEGACY_MAC])
        if cleaned != original:
            updates[path] = cleaned

    if not updates:
        return

    locks = {}
    try:
        # Use Git's conventional exclusive locks and prepare every candidate before
        # changing either file. Existing mode is retained; a fresh global is 0600.
        for path, (_, original) in snapshots.items():
            content = updates.get(path, original)
            lock = path.with_name(path.name + ".lock")
            fd = os.open(lock, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            locks[path] = lock
            with os.fdopen(fd, "wb") as stream:
                stream.write(content)
                stream.flush()
                info = snapshots[path][0]
                os.fchmod(stream.fileno(), stat.S_IMODE(info.st_mode) if info else 0o600)
                os.fsync(stream.fileno())
            validate_git_syntax(lock)
            check_managed_includes(path, lock, home, 0)
        if any(not unchanged(path, info) for path, (info, _) in snapshots.items()):
            raise UnsafeMigration("global config changed during migration")
        # Publish the validated owner first so interruption cannot remove signing
        # policy. Until cleanup succeeds both blocks may load; a rerun retires the
        # obsolete one. Neither global file nor its unrelated content is deleted.
        for path in [target, *legacy_paths]:
            if path not in updates:
                continue
            os.replace(locks[path], path)
            del locks[path]
    finally:
        for lock in locks.values():
            lock.unlink(missing_ok=True)


def set_identity(identity_bytes):
    """Atomically update or remove the managed git-identity block in ~/.gitconfig."""
    if b"mise:" in identity_bytes and (b">>>" in identity_bytes or b"<<<" in identity_bytes):
        raise UnsafeMigration("identity block cannot contain managed block markers")
    home = require_standard_env()
    target = home / ".gitconfig"
    info, original = read_config(target, home)
    cleaned, _ = extract_owned_block(original, IDENTITY_ID)
    if identity_bytes.strip():
        cleaned = append_block(cleaned, IDENTITY_ID, identity_bytes)
    if cleaned == original:
        return

    lock = target.with_name(target.name + ".lock")
    fd = os.open(lock, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(cleaned)
            stream.flush()
            os.fchmod(stream.fileno(), stat.S_IMODE(info.st_mode) if info else 0o600)
            os.fsync(stream.fileno())
        validate_git_syntax(lock)
        if not unchanged(target, info):
            raise UnsafeMigration("global config changed during identity update")
        os.replace(lock, target)
    except BaseException:
        lock.unlink(missing_ok=True)
        raise


def get_identity_email():
    """Print user.email from the managed identity block or legacy identity.gitconfig."""
    home = require_standard_env()
    target = home / ".gitconfig"
    _, original = read_config(target, home)
    _, identity_body = extract_owned_block(original, IDENTITY_ID)
    if identity_body is None:
        identity_body = read_legacy_identity(home / ".config/git/identity.gitconfig", home)
    return read_email_from_bytes(identity_body)


def main(argv=None):
    parser = argparse.ArgumentParser(add_help=False)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--set-identity", action="store_true")
    mode.add_argument("--get-identity-email", action="store_true")
    args = parser.parse_args(argv)

    if args.get_identity_email:
        try:
            email = get_identity_email()
        except (UnsafeMigration, OSError, RuntimeError):
            return 0
        if email:
            print(email)
        return 0

    if args.set_identity:
        try:
            set_identity(sys.stdin.buffer.read())
        except UnsafeMigration as error:
            print(f"git: {error}; identity update skipped", file=sys.stderr)
            return 1
        except (OSError, RuntimeError):
            print("git: identity update failed (check paths, permissions and .lock files); skipped", file=sys.stderr)
            return 1
        return 0

    try:
        migrate()
    except UnsafeMigration as error:
        print(f"git: {error}; global config update skipped", file=sys.stderr)
    except (OSError, RuntimeError):
        # Exception strings may include private filenames or config fragments.
        print("git: global config update failed (check paths, permissions and .lock files); skipped remaining changes, review and rerun", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
