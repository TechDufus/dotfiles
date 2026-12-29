#!/usr/bin/env python3
"""Run a command on a pseudo-terminal and print the screen a person would be left with.

    tty_screen.py [--cols N] [--rows N] [--interrupt-at TEXT] [--grow-at TEXT] [--raw] -- command [args...]

Escape sequences are replayed, not stripped, so rows an animation forgot to erase show up.
--interrupt-at presses Ctrl-C once TEXT has been drawn. A sequence the replay does not know is
an error, as is a cursor left hidden. Exits with the command's status (128+N for signal N).
"""

import argparse
import fcntl
import os
import pty
import re
import struct
import sys
import termios

TOKEN = re.compile(r"\x1b\[([?0-9;]*)([A-Za-z])|\x1b\][^\x07]*\x07|\x1b([78])|(.)", re.S)


class Screen:
    def __init__(self, cols: int, rows: int) -> None:
        self.cols, self.rows = cols, rows
        self.lines: list[list[str]] = [[]]
        self.x = self.y = 0
        self.wrap = self.cursor = True
        self.saved = (0, 0)  # column, row from the top of the screen

    def top(self) -> int:
        return max(0, len(self.lines) - self.rows)

    def down_to(self, y: int) -> None:
        self.y = y
        while self.y >= len(self.lines):
            self.lines.append([])

    def newline(self) -> None:
        self.y += 1
        if self.y == len(self.lines):
            self.lines.append([])

    def put(self, ch: str) -> None:
        if self.x >= self.cols:
            if self.wrap:
                self.newline()
                self.x = 0
            else:
                self.x = self.cols - 1
        line = self.lines[self.y]
        line.extend(" " * (self.x + 1 - len(line)))
        line[self.x] = ch
        self.x += 1

    def csi(self, args: str, final: str) -> None:
        if final == "m":
            return
        if final == "K" and args in ("", "0"):
            del self.lines[self.y][self.x :]
        elif final == "J" and args in ("", "0"):
            # The rows stay: erasing does not scroll the screen back.
            del self.lines[self.y][self.x :]
            for line in self.lines[self.y + 1 :]:
                line.clear()
        elif final == "A":
            self.y = max(self.top(), self.y - int(args or 1))
        elif final == "B":
            self.down_to(min(self.top() + self.rows - 1, self.y + int(args or 1)))
        elif final == "G":
            self.x = min(self.cols, int(args or 1)) - 1
        elif final in "hl" and args == "?7":
            self.wrap = final == "h"
        elif final in "hl" and args == "?25":
            self.cursor = final == "h"
        elif final in "hl" and args == "?2026":
            pass  # synchronized output: affects when a frame shows, not what it shows
        else:
            raise SystemExit(f"tty_screen: unknown sequence ESC[{args}{final}")

    def feed(self, text: str) -> None:
        for match in TOKEN.finditer(text):
            args, final, cursor, ch = match.groups()
            if final:
                self.csi(args, final)
            elif cursor == "7":
                self.saved = (self.x, self.y - self.top())
            elif cursor == "8":
                self.x = self.saved[0]
                self.down_to(self.top() + self.saved[1])
            elif ch == "\n":
                self.newline()
            elif ch == "\r":
                self.x = 0
            elif ch and ch >= " ":
                self.put(ch)

    def text(self) -> str:
        return "\n".join("".join(line).rstrip() for line in self.lines).rstrip("\n")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--cols", type=int, default=80)
    parser.add_argument("--rows", type=int, default=24)
    parser.add_argument("--interrupt-at", default="")
    parser.add_argument("--grow-at", default="", help="add a terminal row once TEXT has been drawn")
    parser.add_argument("--raw", action="store_true", help="emit the original frames instead of the settled screen")
    parser.add_argument("command", nargs="+")
    opts = parser.parse_args()

    pid, fd = pty.fork()
    if pid == 0:
        # Size the terminal before the command can read it.
        fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", opts.rows, opts.cols, 0, 0))
        os.execvp(opts.command[0], opts.command)
    raw, trigger = bytearray(), opts.interrupt_at.encode()
    grow = opts.grow_at.encode()
    while True:
        try:
            chunk = os.read(fd, 65536)
        except OSError:  # Linux reports the closed terminal as EIO
            break
        if not chunk:
            break
        raw += chunk
        if grow and grow in raw:
            fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", opts.rows + 1, opts.cols, 0, 0))
            grow = b""
        if trigger and trigger in raw:
            os.write(fd, b"\x03")
            trigger = b""
    _, status = os.waitpid(pid, 0)

    screen = Screen(opts.cols, opts.rows)
    screen.feed(raw.decode("utf-8", "replace"))
    if opts.raw:
        sys.stdout.buffer.write(raw)
    else:
        sys.stdout.reconfigure(encoding="utf-8")
        print(screen.text())
    if not (screen.cursor and screen.wrap):
        raise SystemExit("tty_screen: the terminal was left with a hidden cursor or no wrapping")
    return os.WEXITSTATUS(status) if os.WIFEXITED(status) else 128 + os.WTERMSIG(status)


if __name__ == "__main__":
    sys.exit(main())
