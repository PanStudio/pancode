#!/usr/bin/env python3
# SPDX-License-Identifier: LicenseRef-PanCode-1.0
# SPDX-FileCopyrightText: 2026 Anthony Kougkas
"""Transparent PTY tap for PanTerm captures.

Runs between PanTerm and the sandboxed command without touching TERM_PROGRAM or
PANTERM_* environment variables. Mirrors all stdout bytes to $PANCODE_TAP_LOG
and records the terminal geometry to $PANCODE_TAP_SIZE so the capture harness
can inspect screen text in a detached tmux mirror while PanTerm renders natively.
"""

import fcntl
import os
import pty
import select
import signal
import struct
import sys
import termios
import tty


def get_winsize(fd):
    try:
        return struct.unpack("HHHH", fcntl.ioctl(fd, termios.TIOCGWINSZ, b"\x00" * 8))
    except OSError:
        return (36, 120, 0, 0)


def set_winsize(fd, rows, cols, xpix=0, ypix=0):
    try:
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, xpix, ypix))
    except OSError:
        pass


def write_size(path, rows, cols):
    if not path:
        return
    try:
        tmp = f"{path}.tmp"
        with open(tmp, "w", encoding="utf-8") as handle:
            handle.write(f"{cols} {rows}\n")
        os.replace(tmp, path)
    except OSError:
        pass


def main():
    if len(sys.argv) < 2:
        sys.exit(2)
    log_path = os.environ.get("PANCODE_TAP_LOG", "")
    size_path = os.environ.get("PANCODE_TAP_SIZE", "")
    cmd = sys.argv[1:]

    stdin_fd = sys.stdin.fileno()
    stdout_fd = sys.stdout.fileno()
    rows, cols, xpix, ypix = get_winsize(stdin_fd)
    write_size(size_path, rows, cols)

    pid, master_fd = pty.fork()
    if pid == 0:
        os.execvp(cmd[0], cmd)
        os._exit(127)

    set_winsize(master_fd, rows, cols, xpix, ypix)

    old_tty = None
    try:
        old_tty = termios.tcgetattr(stdin_fd)
        tty.setraw(stdin_fd)
    except termios.error:
        old_tty = None

    def on_winch(_signum, _frame):
        r, c, xp, yp = get_winsize(stdin_fd)
        set_winsize(master_fd, r, c, xp, yp)
        write_size(size_path, r, c)

    signal.signal(signal.SIGWINCH, on_winch)

    log_fd = None
    if log_path:
        log_fd = os.open(log_path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)

    try:
        while True:
            try:
                rfds, _, _ = select.select([master_fd, stdin_fd], [], [], 0.25)
            except InterruptedError:
                continue
            if master_fd in rfds:
                try:
                    data = os.read(master_fd, 65536)
                except OSError:
                    break
                if not data:
                    break
                os.write(stdout_fd, data)
                if log_fd is not None:
                    os.write(log_fd, data)
            if stdin_fd in rfds:
                try:
                    data = os.read(stdin_fd, 65536)
                except OSError:
                    break
                if not data:
                    break
                os.write(master_fd, data)
    finally:
        if log_fd is not None:
            os.close(log_fd)
        if old_tty is not None:
            try:
                termios.tcsetattr(stdin_fd, termios.TCSADRAIN, old_tty)
            except termios.error:
                pass
        os.close(master_fd)
        _, status = os.waitpid(pid, 0)
        if os.WIFEXITED(status):
            sys.exit(os.WEXITSTATUS(status))
        sys.exit(1)


if __name__ == "__main__":
    main()
