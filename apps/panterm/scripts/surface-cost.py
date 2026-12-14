#!/usr/bin/env python3
# SPDX-License-Identifier: LicenseRef-PanCode-1.0
# SPDX-FileCopyrightText: 2026 Anthony Kougkas
"""What one tab and one pane cost the PanCode window (Linux).

Starts a scratch window on $DISPLAY with its own config and runtime directory, opens idle
`/bin/sh` surfaces through the control channel and reads the cost from /proc:

  surface-cost.py <panterm binary> [--tabs 20] [--low 50] [--high 500] [--cycles 10] [--backend webgpu]

It never touches a running window: point DISPLAY at a virtual display (Xvfb) to keep it off
the desktop. Scratch files go under $TMPDIR and are removed at the end.
"""
import argparse
import glob
import json
import os
import resource
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import time

CONFIG = """\
confirm-before-quit = false
shell-integration = false
scrollback-history-limit = 10000
margin = [0]
[shell]
program = "/bin/sh"
args = []
[window]
width = 1920
height = 1080
[navigation]
mode = "Tab"
hide-if-single = false
[renderer]
strategy = "Events"
{backend}
[fonts]
size = 15
[cursor]
blinking = false
"""


def request(sock_path, *fields):
    """One control request: (reply fields, round trip in ms)."""
    payload = b"".join(f.encode() + b"\0" for f in fields)
    start = time.perf_counter()
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
        s.settimeout(60)
        s.connect(sock_path)
        s.sendall(struct.pack("<I", len(payload)) + payload)
        data = b""
        while len(data) < 4 or len(data) < 4 + struct.unpack("<I", data[:4])[0]:
            chunk = s.recv(65536)
            if not chunk:
                break
            data += chunk
    ms = (time.perf_counter() - start) * 1000
    reply = data[4:].decode().split("\0")[:-1]
    if not reply or reply[0] != "ok":
        raise RuntimeError(f"{fields[0]} refused: {reply[:3]}")
    return reply[1:], ms


def pss_mb(pid):
    try:
        with open(f"/proc/{pid}/smaps_rollup") as f:
            return next(int(line.split()[1]) for line in f if line.startswith("Pss:")) / 1024
    except (OSError, StopIteration):
        return 0.0


def children(pid):
    kids = []
    for path in glob.glob(f"/proc/{pid}/task/*/children"):
        try:
            with open(path) as f:
                kids += [int(x) for x in f.read().split()]
        except OSError:
            pass
    return kids + [grandchild for kid in kids for grandchild in children(kid)]


class Window:
    def __init__(self, binary, scratch, backend=""):
        config_dir = os.path.join(scratch, "config")
        runtime_dir = os.path.join(scratch, "run")
        os.makedirs(config_dir)
        os.makedirs(runtime_dir, mode=0o700)
        with open(os.path.join(config_dir, "config.toml"), "w") as f:
            f.write(CONFIG.format(backend=f'backend = "{backend}"' if backend else ""))
        env = {**os.environ, "XDG_RUNTIME_DIR": runtime_dir}
        env.pop("WAYLAND_DISPLAY", None)
        env.pop("PANTERM_CONTROL", None)
        log = open(os.path.join(scratch, "window.log"), "w")
        # A pane holds six descriptors and the window keeps the limit it starts with.
        hard = resource.getrlimit(resource.RLIMIT_NOFILE)[1]
        resource.setrlimit(resource.RLIMIT_NOFILE, (hard, hard))
        self.process = subprocess.Popen(
            [binary, "--config-dir", config_dir], env=env, stdout=log, stderr=log, cwd=scratch
        )
        self.pid = self.process.pid
        deadline = time.time() + 30
        pattern = os.path.join(runtime_dir, "pancode", "control-*.sock")
        fallback = os.path.join(config_dir, "control.sock")
        while not (found := glob.glob(pattern) + glob.glob(fallback)):
            if self.process.poll() is not None or time.time() > deadline:
                raise RuntimeError(f"the window did not open its control channel: {scratch}/window.log")
            time.sleep(0.1)
        self.sock = found[0]
        self.first_tab = request(self.sock, "list")[0][1]
        self.tabs = {}  # tab id -> queue of (pane id, split depth), oldest first
        self.panes = 1

    def open_tab(self):
        (tab, pane), ms = request(self.sock, "open-tab", "", "", "cost", "0")
        self.tabs[tab] = [(pane, 0)]
        self.panes += 1
        return ms

    def open_pane(self):
        """Split the least split pane of the least full tab, alternating direction by depth."""
        queue = min(self.tabs.values(), key=len)
        pane, depth = queue.pop(0)
        (new,), ms = request(self.sock, "open-pane", pane, "down" if depth % 2 else "right", "", "", "cost", "0")
        queue += [(pane, depth + 1), (new, depth + 1)]
        self.panes += 1
        return ms

    def grow(self, tabs, panes):
        """Open up to `tabs` worker tabs, then split until `panes` exist. Returns each open's ms."""
        times = []
        while len(self.tabs) < tabs and self.panes < panes:
            times.append(self.open_tab())
        while self.panes < panes:
            times.append(self.open_pane())
        return times

    def close_all(self):
        for tab in list(self.tabs):
            request(self.sock, "close", tab)
        self.tabs.clear()
        self.panes = 1

    def cost(self):
        """Settled cost: memory is read once it stops moving."""
        last = -1.0
        for _ in range(40):
            time.sleep(0.5)
            now = pss_mb(self.pid)
            if abs(now - last) < 0.05:
                break
            last = now
        kids = children(self.pid)
        return {
            "panes": self.panes,
            "window_mb": pss_mb(self.pid),
            "children": len(kids),
            "children_mb": sum(pss_mb(k) for k in kids),
            "threads": len(os.listdir(f"/proc/{self.pid}/task")),
        }


def last_ten(times):
    tail = sorted(times[-10:])
    return tail[len(tail) // 2]


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("binary")
    parser.add_argument("--tabs", type=int, default=20, help="worker tabs the panes are spread over")
    parser.add_argument("--low", type=int, default=50, help="pane count of the first reading")
    parser.add_argument("--high", type=int, default=500, help="pane count of the second reading")
    parser.add_argument("--cycles", type=int, default=10, help="open and close rounds of 100 panes")
    parser.add_argument("--backend", default="", help="renderer backend; webgpu is the one Windows uses")
    parser.add_argument("--json", action="store_true", help="print the raw readings as well")
    args = parser.parse_args()
    if not os.environ.get("DISPLAY"):
        sys.exit("surface-cost: set DISPLAY to the display the scratch window opens on (Xvfb keeps it off the desktop)")

    scratch = tempfile.mkdtemp(prefix="surface-cost.")
    window = Window(os.path.abspath(args.binary), scratch, args.backend)
    try:
        # Warm up once so one-time costs (font and glyph caches, the tab strip) are not charged to a surface.
        window.grow(args.tabs, 100)
        window.close_all()
        start = window.cost()

        after_cycles = start
        for _ in range(args.cycles):
            window.grow(args.tabs, 101)
            window.close_all()
        if args.cycles:
            after_cycles = window.cost()

        window.grow(args.tabs, 1 + args.tabs)
        tabs_only = window.cost()
        open_low = last_ten(window.grow(args.tabs, args.low))
        low = window.cost()
        open_high = last_ten(window.grow(args.tabs, args.high))
        high = window.cost()
    finally:
        window.process.kill()
        window.process.wait()
        shutil.rmtree(scratch, ignore_errors=True)

    def per(a, b, key):
        return (b[key] - a[key]) / (b["panes"] - a["panes"])

    drift = (after_cycles["window_mb"] - start["window_mb"]) / start["window_mb"] * 100
    rows = [
        ("Window memory per tab (one full-size pane)", f"{per(after_cycles, tabs_only, 'window_mb'):.2f} MB"),
        ("Window memory per split pane", f"{per(low, high, 'window_mb'):.2f} MB"),
        ("Threads per pane", f"{per(low, high, 'threads'):.2f}"),
        ("Extra processes per pane", f"{per(low, high, 'children'):.2f}"),
        ("Real memory per split pane", f"{per(low, high, 'window_mb') + per(low, high, 'children_mb'):.2f} MB"),
        (f"Time to open one more at {low['panes']} panes", f"{open_low:.1f} ms"),
        (f"Time to open one more at {high['panes']} panes", f"{open_high:.1f} ms"),
        (
            f"After {args.cycles} rounds of opening and closing 100 panes",
            f"{after_cycles['window_mb']:.1f} MB from {start['window_mb']:.1f} MB ({drift:+.1f}%)",
        ),
    ]
    width = max(len(name) for name, _ in rows)
    for name, value in rows:
        print(f"{name:<{width}}  {value}")
    if args.json:
        print(json.dumps({"start": start, "after_cycles": after_cycles, "tabs": tabs_only, "low": low, "high": high}))


if __name__ == "__main__":
    main()
