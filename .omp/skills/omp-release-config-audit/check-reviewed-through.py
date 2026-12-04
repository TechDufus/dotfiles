"""Print the tracked release-audit baseline only after format validation."""

import re
import subprocess
import sys
from pathlib import Path

# SemVer 2.0.0 numeric identifiers cannot have leading zeroes. Build identifiers can.
NUMBER = rb"(?:0|[1-9][0-9]*)"
PRE = rb"(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][A-Za-z0-9-]*)"
BUILD = rb"[A-Za-z0-9-]+"
VERSION_LINE = re.compile(
    rb"%s\.%s\.%s(?:-%s(?:\.%s)*)?(?:\+%s(?:\.%s)*)?\n"
    % (NUMBER, NUMBER, NUMBER, PRE, PRE, BUILD, BUILD)
)


def main() -> int:
    baseline = Path(__file__).resolve().with_name("reviewed-through")
    try:
        modes = subprocess.check_output(
            ["git", "ls-files", "--format=%(objectmode)", "--", baseline.name],
            cwd=baseline.parent,
            stderr=subprocess.DEVNULL,
        )
        if modes in (b"100644\n", b"100755\n") and not baseline.is_symlink() and baseline.is_file():
            version = baseline.read_bytes()
            if VERSION_LINE.fullmatch(version):
                sys.stdout.buffer.write(version)
                return 0
    except (OSError, subprocess.CalledProcessError):
        pass
    print(f"{baseline.name}: expected a tracked regular file with one SemVer and a final LF", file=sys.stderr)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
