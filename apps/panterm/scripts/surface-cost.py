#!/usr/bin/env python3
# SPDX-License-Identifier: LicenseRef-PanCode-1.0
# SPDX-FileCopyrightText: 2026 Anthony Kougkas
"""What one tab, one split pane and one hidden surface cost the PanCode window (Linux and Windows).

Starts a scratch window with its own config and runtime directory, opens idle shell (or custom
`--command`) surfaces through the control channel and measures window and child cost:

  surface-cost.py <panterm binary> [--tabs 20] [--low 50] [--high 500] [--cycles 10] [--backend webgpu]

On Linux, if DISPLAY is unset, a private Xvfb is started automatically and stopped on exit.
On Windows, control requests go through a persistent `panterm.exe --control-relay` child and
memory is sampled via PowerShell (`Get-Process` / `Get-CimInstance Win32_Process`).
Scratch files go under $TMPDIR (or system temp) and are removed at the end.
"""
import argparse
import glob
import json
import os
import shlex
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import time

if sys.platform != "win32":
    import resource

IS_WINDOWS = sys.platform == "win32"

CONFIG = """\
confirm-before-quit = false
shell-integration = false
scrollback-history-limit = 10000
margin = [0]
[shell]
program = {program}
args = [{args}]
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


class RelayUnreachableError(RuntimeError):
    """Raised when --control-relay reports that the window's control pipe is not reachable yet."""


def encode_fields(fields):
    return b"".join(f.encode("utf-8") + b"\0" for f in fields)


def decode_fields(payload):
    if not payload.endswith(b"\0"):
        raise RuntimeError(f"malformed control frame: {payload!r}")
    return payload[:-1].decode("utf-8").split("\0")


def read_exact(stream, n):
    buf = bytearray()
    while len(buf) < n:
        chunk = stream.read(n - len(buf))
        if not chunk:
            raise EOFError("control channel closed unexpectedly")
        buf.extend(chunk)
    return bytes(buf)


def read_frame(stream):
    header = read_exact(stream, 4)
    length = struct.unpack("<I", header)[0]
    return read_exact(stream, length)


def request_unix(sock_path, *fields):
    """One control request over a Unix domain socket: (reply fields, round trip in ms)."""
    payload = encode_fields(fields)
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
    reply = decode_fields(data[4:]) if len(data) > 4 else []
    if not reply or reply[0] != "ok":
        raise RuntimeError(f"{fields[0]} refused: {reply[:3]}")
    return reply[1:], ms


class ControlRelay:
    """Persistent `panterm --config-dir <dir> --control-relay` client (used on Windows)."""

    def __init__(self, binary, config_dir, env, log_path):
        self.log = open(log_path, "w")
        self.proc = subprocess.Popen(
            [binary, "--config-dir", config_dir, "--control-relay"],
            env=env,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=self.log,
        )
        self.seq = 0

    def request(self, *fields):
        self.seq += 1
        seq = str(self.seq)
        payload = encode_fields([seq, *fields])
        start = time.perf_counter()
        self.proc.stdin.write(struct.pack("<I", len(payload)) + payload)
        self.proc.stdin.flush()

        reply = None
        while True:
            frame = decode_fields(read_frame(self.proc.stdout))
            if not frame or frame[0] != seq:
                raise RuntimeError(f"unexpected relay frame for seq {seq}: {frame!r}")
            body = frame[1:]
            if not body:
                break
            if body[0] == "unreachable":
                # On connect error the relay emits only `[seq, "unreachable", msg]` with no end frame.
                raise RelayUnreachableError(body[1] if len(body) > 1 else "unreachable")
            if reply is None:
                reply = body
        ms = (time.perf_counter() - start) * 1000
        if not reply or reply[0] != "ok":
            raise RuntimeError(f"{fields[0]} refused: {reply[:3] if reply else []}")
        return reply[1:], ms

    def close(self):
        if self.proc.stdin is not None:
            try:
                self.proc.stdin.close()
            except OSError:
                pass
        if self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait()
        self.log.close()


def pss_mb(pid):
    try:
        with open(f"/proc/{pid}/smaps_rollup") as f:
            return next(int(line.split()[1]) for line in f if line.startswith("Pss:")) / 1024
    except (OSError, StopIteration):
        return 0.0


def children_linux(pid):
    kids = []
    for path in glob.glob(f"/proc/{pid}/task/*/children"):
        try:
            with open(path) as f:
                kids += [int(x) for x in f.read().split()]
        except OSError:
            pass
    return kids + [grandchild for kid in kids for grandchild in children_linux(kid)]


def _run_powershell(script):
    exe = shutil.which("powershell.exe") or shutil.which("powershell") or shutil.which("pwsh")
    if not exe:
        raise RuntimeError("PowerShell was not found in PATH")
    res = subprocess.run(
        [exe, "-NoProfile", "-NonInteractive", "-Command", script],
        capture_output=True,
        text=True,
        check=True,
    )
    return res.stdout.strip()


def sample_window_mem_windows(pid):
    script = (
        f"$p = Get-Process -Id {int(pid)} -ErrorAction SilentlyContinue; "
        'if ($p) { "$($p.WorkingSet64 / 1MB) $($p.PrivateMemorySize64 / 1MB)" } else { "0 0" }'
    )
    out = _run_powershell(script)
    parts = out.split()
    if len(parts) >= 2:
        return float(parts[0]), float(parts[1])
    return 0.0, 0.0


def sample_tree_windows(pid):
    script = f"""
$root = {int(pid)}
$procs = Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,WorkingSetSize,PrivatePageCount,ThreadCount
$byParent = @{{}}
$byId = @{{}}
foreach ($p in $procs) {{
    $id = [int]$p.ProcessId
    $ppid = [int]$p.ParentProcessId
    $byId[$id] = $p
    if (-not $byParent.ContainsKey($ppid)) {{
        $byParent[$ppid] = [System.Collections.Generic.List[int]]::new()
    }}
    $byParent[$ppid].Add($id)
}}
$w = $byId[$root]
$kids = [System.Collections.Generic.List[int]]::new()
$seen = [System.Collections.Generic.HashSet[int]]::new()
[void]$seen.Add($root)
$queue = [System.Collections.Generic.Queue[int]]::new()
$queue.Enqueue($root)
while ($queue.Count -gt 0) {{
    $cur = $queue.Dequeue()
    if ($byParent.ContainsKey($cur)) {{
        foreach ($cid in $byParent[$cur]) {{
            if ($seen.Add($cid)) {{
                $kids.Add($cid)
                $queue.Enqueue($cid)
            }}
        }}
    }}
}}
$cws = 0.0
$cpriv = 0.0
foreach ($cid in $kids) {{
    $kp = $byId[$cid]
    if ($kp) {{
        $cws += [double]$kp.WorkingSetSize
        $cpriv += [double]$kp.PrivatePageCount
    }}
}}
@{{
    window_mb = if ($w) {{ [double]$w.WorkingSetSize / 1MB }} else {{ 0.0 }}
    window_private_mb = if ($w) {{ [double]$w.PrivatePageCount / 1MB }} else {{ 0.0 }}
    children = $kids.Count
    children_mb = $cws / 1MB
    children_private_mb = $cpriv / 1MB
    threads = if ($w) {{ [int]$w.ThreadCount }} else {{ 0 }}
}} | ConvertTo-Json -Compress
"""
    raw = _run_powershell(script)
    data = json.loads(raw)
    return {
        "window_mb": float(data.get("window_mb", 0.0)),
        "window_private_mb": float(data.get("window_private_mb", 0.0)),
        "children": int(data.get("children", 0)),
        "children_mb": float(data.get("children_mb", 0.0)),
        "children_private_mb": float(data.get("children_private_mb", 0.0)),
        "threads": int(data.get("threads", 0)),
    }


def start_xvfb(scratch):
    if not shutil.which("Xvfb"):
        sys.exit(
            "surface-cost: DISPLAY is unset and Xvfb was not found in PATH; "
            "install Xvfb or set DISPLAY to the display the scratch window opens on"
        )
    log_path = os.path.join(scratch, "xvfb.log")
    for n in range(99, 200):
        lock_file = f"/tmp/.X{n}-lock"
        sock_file = f"/tmp/.X11-unix/X{n}"
        if os.path.exists(lock_file) or os.path.exists(sock_file):
            continue
        display = f":{n}"
        log = open(log_path, "w")
        proc = subprocess.Popen(
            ["Xvfb", display, "-screen", "0", "1920x1080x24"],
            stdout=log,
            stderr=log,
        )
        deadline = time.time() + 5
        while time.time() < deadline:
            if proc.poll() is not None:
                break
            if os.path.exists(sock_file):
                return proc, display, log
            time.sleep(0.05)
        if proc.poll() is None:
            return proc, display, log
        log.close()
    sys.exit(f"surface-cost: could not start Xvfb on an unused display (see {log_path})")


def parse_command_spec(spec):
    if not spec:
        return []
    if os.path.isfile(spec):
        return [spec]
    parts = shlex.split(spec, posix=not IS_WINDOWS)
    if IS_WINDOWS:
        cleaned = []
        for p in parts:
            if len(p) >= 2 and p[0] == p[-1] and p[0] in ('"', "'"):
                cleaned.append(p[1:-1])
            else:
                cleaned.append(p)
        return cleaned
    return parts


def resolve_shell(shell_spec):
    if not shell_spec:
        return ("cmd.exe", ["/k"]) if IS_WINDOWS else ("/bin/sh", [])
    parts = parse_command_spec(shell_spec)
    prog, args = parts[0], parts[1:]
    if IS_WINDOWS and os.path.basename(prog).lower() == "cmd.exe" and not args:
        args = ["/k"]
    return prog, args


def render_config(shell_prog, shell_args, backend):
    args_toml = ", ".join(json.dumps(a) for a in shell_args)
    backend_line = f"backend = {json.dumps(backend)}" if backend else ""
    return CONFIG.format(
        program=json.dumps(shell_prog),
        args=args_toml,
        backend=backend_line,
    )


def scrollback_command(lines):
    if IS_WINDOWS:
        return (
            f"for /L %i in (1,1,{lines}) do "
            "@echo scrollback line %i 0123456789abcdef0123456789abcdef\r"
        )
    return (
        f"awk 'BEGIN{{for(i=1;i<={lines};i++)"
        'print "scrollback line " i " 0123456789abcdef0123456789abcdef"}\'\r'
    )


class Window:
    def __init__(
        self,
        binary,
        scratch,
        backend="",
        shell_prog=None,
        shell_args=None,
        command=None,
        display=None,
    ):
        self.binary = binary
        self.scratch = scratch
        self.shell_prog = shell_prog or ("cmd.exe" if IS_WINDOWS else "/bin/sh")
        self.shell_args = list(shell_args) if shell_args is not None else (["/k"] if IS_WINDOWS else [])
        self.command = list(command) if command else []
        self.relay = None
        self.sock = None

        config_dir = os.path.join(scratch, "config")
        os.makedirs(config_dir)
        with open(os.path.join(config_dir, "config.toml"), "w", encoding="utf-8") as f:
            f.write(render_config(self.shell_prog, self.shell_args, backend))

        env = dict(os.environ)
        env.pop("PANTERM_CONTROL", None)
        if not IS_WINDOWS:
            runtime_dir = os.path.join(scratch, "run")
            os.makedirs(runtime_dir, mode=0o700)
            env["XDG_RUNTIME_DIR"] = runtime_dir
            env.pop("WAYLAND_DISPLAY", None)
            if display is not None:
                env["DISPLAY"] = display
            # A pane holds six descriptors and the window keeps the limit it starts with.
            hard = resource.getrlimit(resource.RLIMIT_NOFILE)[1]
            resource.setrlimit(resource.RLIMIT_NOFILE, (hard, hard))

        self.log = open(os.path.join(scratch, "window.log"), "w")
        self.process = None
        try:
            self.process = subprocess.Popen(
                [binary, "--config-dir", config_dir],
                env=env,
                stdout=self.log,
                stderr=self.log,
                cwd=scratch,
            )
            self.pid = self.process.pid
            deadline = time.time() + 30

            if IS_WINDOWS:
                relay_log = os.path.join(scratch, "relay.log")
                self.relay = ControlRelay(binary, config_dir, env, relay_log)
                while True:
                    if self.process.poll() is not None or time.time() > deadline:
                        raise RuntimeError(
                            f"the window did not open its control channel: {scratch}/window.log"
                        )
                    if self.relay.proc.poll() is not None:
                        self.relay.close()
                        time.sleep(0.1)
                        self.relay = ControlRelay(binary, config_dir, env, relay_log)
                    try:
                        reply, _ = self.relay.request("list")
                        self.first_tab = reply[1]
                        break
                    except (RelayUnreachableError, EOFError, OSError):
                        time.sleep(0.1)
            else:
                pattern = os.path.join(runtime_dir, "pancode", "control-*.sock")
                fallback = os.path.join(config_dir, "control.sock")
                while not (found := glob.glob(pattern) + glob.glob(fallback)):
                    if self.process.poll() is not None or time.time() > deadline:
                        raise RuntimeError(
                            f"the window did not open its control channel: {scratch}/window.log"
                        )
                    time.sleep(0.1)
                self.sock = found[0]
                self.first_tab = self.request("list")[0][1]
        except Exception:
            self.close()
            raise

        self.tabs = {}  # tab id -> queue of (pane id, split depth), oldest first
        self.hidden_tabs = []  # list of (tab id, pane id)
        self.filled_panes = set()
        self.panes = 1

    def request(self, *fields):
        if IS_WINDOWS:
            return self.relay.request(*fields)
        return request_unix(self.sock, *fields)

    def _visible_tag(self):
        return "cost/command" if self.command else "cost"

    def _visible_launch_fields(self):
        return self.command

    def _hidden_launch_fields(self):
        return self.command if self.command else [self.shell_prog, *self.shell_args]

    def open_tab(self):
        (tab, pane), ms = self.request(
            "open-tab", "", "", self._visible_tag(), "0", *self._visible_launch_fields()
        )
        self.tabs[tab] = [(pane, 0)]
        self.panes += 1
        return ms

    def open_pane(self):
        """Split the least split pane of the least full tab, alternating direction by depth."""
        queue = min(self.tabs.values(), key=len)
        pane, depth = queue.pop(0)
        (new,), ms = self.request(
            "open-pane",
            pane,
            "down" if depth % 2 else "right",
            "",
            "",
            self._visible_tag(),
            "0",
            *self._visible_launch_fields(),
        )
        queue += [(pane, depth + 1), (new, depth + 1)]
        self.panes += 1
        return ms

    def open_hidden_tab(self):
        (tab, pane), ms = self.request(
            "open-tab-hidden", "", "", "cost/command", "0", *self._hidden_launch_fields()
        )
        self.hidden_tabs.append((tab, pane))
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

    def grow_hidden(self, count):
        """Open hidden tabs until `count` hidden surfaces exist. Returns each open's ms."""
        times = []
        while len(self.hidden_tabs) < count:
            times.append(self.open_hidden_tab())
        return times

    def all_managed_panes(self):
        panes = [pane for queue in self.tabs.values() for pane, _ in queue]
        panes.extend(pane for _, pane in self.hidden_tabs)
        return panes

    def fill_scrollback(self, lines):
        if lines <= 0:
            return
        cmd = scrollback_command(lines)
        sent = 0
        for pane in self.all_managed_panes():
            if pane not in self.filled_panes:
                self.request("send", pane, cmd)
                self.filled_panes.add(pane)
                sent += 1
        if sent:
            time.sleep(1.0 if lines >= 1000 else 0.5)

    def close_all(self):
        for tab, queue in list(self.tabs.items()):
            self.request("close", tab)
            for pane, _ in queue:
                self.filled_panes.discard(pane)
        self.tabs.clear()
        self.panes = 1 + len(self.hidden_tabs)

    def close_all_hidden(self):
        for tab, pane in list(self.hidden_tabs):
            self.request("close", tab)
            self.filled_panes.discard(pane)
        self.hidden_tabs.clear()
        self.panes = 1 + sum(len(q) for q in self.tabs.values())

    def cost(self):
        """Settled cost: memory is read once it stops moving."""
        if IS_WINDOWS:
            last_ws, last_priv = -1.0, -1.0
            for _ in range(40):
                time.sleep(0.5)
                now_ws, now_priv = sample_window_mem_windows(self.pid)
                if abs(now_ws - last_ws) < 0.05 and abs(now_priv - last_priv) < 0.05:
                    break
                last_ws, last_priv = now_ws, now_priv
            sample = sample_tree_windows(self.pid)
            sample["panes"] = self.panes
            sample["hidden"] = len(self.hidden_tabs)
            return sample

        last = -1.0
        for _ in range(40):
            time.sleep(0.5)
            now = pss_mb(self.pid)
            if abs(now - last) < 0.05:
                break
            last = now
        kids = children_linux(self.pid)
        return {
            "panes": self.panes,
            "hidden": len(self.hidden_tabs),
            "window_mb": pss_mb(self.pid),
            "children": len(kids),
            "children_mb": sum(pss_mb(k) for k in kids),
            "threads": len(os.listdir(f"/proc/{self.pid}/task")),
        }

    def close(self):
        if self.relay is not None:
            self.relay.close()
            self.relay = None
        if self.process is not None:
            if self.process.poll() is None:
                self.process.kill()
            self.process.wait()
            self.process = None
        if not self.log.closed:
            self.log.close()


def last_ten(times):
    if not times:
        return 0.0
    tail = sorted(times[-10:])
    return tail[len(tail) // 2]


def per(a, b, key, count_key="panes"):
    delta = b[count_key] - a[count_key]
    return (b[key] - a[key]) / delta if delta else 0.0


def pct_drift(before, after):
    return ((after - before) / before * 100) if before else 0.0


def fmt_mb(ws, priv=None):
    if priv is not None:
        return f"{ws:.2f} MB WS / {priv:.2f} MB private"
    return f"{ws:.2f} MB"


def fmt_cycles(before, after):
    drift_ws = pct_drift(before["window_mb"], after["window_mb"])
    if IS_WINDOWS:
        drift_priv = pct_drift(before["window_private_mb"], after["window_private_mb"])
        return (
            f"{after['window_mb']:.1f} MB WS / {after['window_private_mb']:.1f} MB private "
            f"from {before['window_mb']:.1f} MB WS / {before['window_private_mb']:.1f} MB private "
            f"({drift_ws:+.1f}% WS / {drift_priv:+.1f}% private)"
        )
    return f"{after['window_mb']:.1f} MB from {before['window_mb']:.1f} MB ({drift_ws:+.1f}%)"


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("binary")
    parser.add_argument("--tabs", type=int, default=20, help="worker tabs the panes are spread over")
    parser.add_argument("--low", type=int, default=50, help="pane / hidden surface count of the first reading")
    parser.add_argument("--high", type=int, default=500, help="pane / hidden surface count of the second reading")
    parser.add_argument("--cycles", type=int, default=10, help="open and close rounds of 100 surfaces")
    parser.add_argument("--backend", default="", help="renderer backend; webgpu is the one Windows uses")
    parser.add_argument("--shell", default="", help="shell program (and optional args) for config.toml and idle surfaces")
    parser.add_argument("--command", default="", help="custom command to launch inside each surface instead of idle shell")
    parser.add_argument(
        "--scrollback",
        type=int,
        default=0,
        help="emit N lines of output into each opened surface via send before sampling memory",
    )
    parser.add_argument("--no-hidden", action="store_true", help="skip hidden surface measurements")
    parser.add_argument("--hidden-only", action="store_true", help="run only hidden surface measurements")
    parser.add_argument("--json", action="store_true", help="print the raw readings as well")
    args = parser.parse_args()

    if args.no_hidden and args.hidden_only:
        parser.error("--no-hidden and --hidden-only cannot be used together")

    shell_prog, shell_args = resolve_shell(args.shell)
    command = parse_command_spec(args.command)
    if command and args.scrollback > 0:
        parser.error("--scrollback cannot be combined with --command")
    if (
        IS_WINDOWS
        and args.scrollback > 0
        and args.shell
        and os.path.basename(shell_prog).lower() not in ("cmd", "cmd.exe")
    ):
        parser.error("--scrollback on Windows only supports the default cmd.exe shell")

    scratch = tempfile.mkdtemp(prefix="surface-cost.")
    xvfb_proc = None
    xvfb_log = None
    window = None
    display = None

    visible_data = None
    hidden_data = None

    try:
        if not IS_WINDOWS and not os.environ.get("DISPLAY"):
            xvfb_proc, display, xvfb_log = start_xvfb(scratch)

        window = Window(
            os.path.abspath(args.binary),
            scratch,
            backend=args.backend,
            shell_prog=shell_prog,
            shell_args=shell_args,
            command=command,
            display=display,
        )

        if not args.hidden_only:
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
            window.fill_scrollback(args.scrollback)
            tabs_only = window.cost()
            open_low = last_ten(window.grow(args.tabs, args.low))
            window.fill_scrollback(args.scrollback)
            low = window.cost()
            open_high = last_ten(window.grow(args.tabs, args.high))
            window.fill_scrollback(args.scrollback)
            high = window.cost()
            window.close_all()

            visible_data = {
                "start": start,
                "after_cycles": after_cycles,
                "tabs": tabs_only,
                "low": low,
                "high": high,
                "open_low": open_low,
                "open_high": open_high,
            }

        if not args.no_hidden:
            # Warm up hidden path once so one-time allocations are not charged to hidden surfaces.
            window.grow_hidden(100)
            window.close_all_hidden()
            hidden_start = window.cost()

            hidden_after_cycles = hidden_start
            for _ in range(args.cycles):
                window.grow_hidden(100)
                window.close_all_hidden()
            if args.cycles:
                hidden_after_cycles = window.cost()

            hidden_open_low = last_ten(window.grow_hidden(args.low))
            window.fill_scrollback(args.scrollback)
            hidden_low = window.cost()
            hidden_open_high = last_ten(window.grow_hidden(args.high))
            window.fill_scrollback(args.scrollback)
            hidden_high = window.cost()
            window.close_all_hidden()

            hidden_data = {
                "start": hidden_start,
                "after_cycles": hidden_after_cycles,
                "low": hidden_low,
                "high": hidden_high,
                "open_low": hidden_open_low,
                "open_high": hidden_open_high,
            }
    finally:
        if window is not None:
            window.close()
        if xvfb_proc is not None:
            xvfb_proc.terminate()
            try:
                xvfb_proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                xvfb_proc.kill()
                xvfb_proc.wait()
        if xvfb_log is not None:
            xvfb_log.close()
        shutil.rmtree(scratch, ignore_errors=True)

    rows = []
    json_out = {}

    if visible_data is not None:
        start = visible_data["start"]
        after_cycles = visible_data["after_cycles"]
        tabs_only = visible_data["tabs"]
        low = visible_data["low"]
        high = visible_data["high"]
        open_low = visible_data["open_low"]
        open_high = visible_data["open_high"]

        tab_ws = per(after_cycles, tabs_only, "window_mb")
        pane_ws = per(low, high, "window_mb")
        real_ws = pane_ws + per(low, high, "children_mb")
        if IS_WINDOWS:
            tab_priv = per(after_cycles, tabs_only, "window_private_mb")
            pane_priv = per(low, high, "window_private_mb")
            real_priv = pane_priv + per(low, high, "children_private_mb")
        else:
            tab_priv = pane_priv = real_priv = None

        rows.extend(
            [
                ("Window memory per tab (one full-size pane)", fmt_mb(tab_ws, tab_priv)),
                ("Window memory per split pane", fmt_mb(pane_ws, pane_priv)),
                ("Threads per pane", f"{per(low, high, 'threads'):.2f}"),
                ("Extra processes per pane", f"{per(low, high, 'children'):.2f}"),
                ("Real memory per split pane", fmt_mb(real_ws, real_priv)),
                (f"Time to open one more at {low['panes']} panes", f"{open_low:.1f} ms"),
                (f"Time to open one more at {high['panes']} panes", f"{open_high:.1f} ms"),
                (
                    f"After {args.cycles} rounds of opening and closing 100 panes",
                    fmt_cycles(start, after_cycles),
                ),
            ]
        )
        json_out.update(
            {
                "start": start,
                "after_cycles": after_cycles,
                "tabs": tabs_only,
                "low": low,
                "high": high,
            }
        )

    if hidden_data is not None:
        h_start = hidden_data["start"]
        h_after = hidden_data["after_cycles"]
        h_low = hidden_data["low"]
        h_high = hidden_data["high"]
        h_open_low = hidden_data["open_low"]
        h_open_high = hidden_data["open_high"]

        h_ws = per(h_low, h_high, "window_mb", count_key="hidden")
        h_real_ws = h_ws + per(h_low, h_high, "children_mb", count_key="hidden")
        if IS_WINDOWS:
            h_priv = per(h_low, h_high, "window_private_mb", count_key="hidden")
            h_real_priv = h_priv + per(h_low, h_high, "children_private_mb", count_key="hidden")
        else:
            h_priv = h_real_priv = None

        rows.extend(
            [
                ("Window memory per hidden surface", fmt_mb(h_ws, h_priv)),
                ("Threads per hidden surface", f"{per(h_low, h_high, 'threads', count_key='hidden'):.2f}"),
                ("Extra processes per hidden surface", f"{per(h_low, h_high, 'children', count_key='hidden'):.2f}"),
                ("Real memory per hidden surface", fmt_mb(h_real_ws, h_real_priv)),
                (f"Time to open one more at {h_low['hidden']} hidden surfaces", f"{h_open_low:.1f} ms"),
                (f"Time to open one more at {h_high['hidden']} hidden surfaces", f"{h_open_high:.1f} ms"),
                (
                    f"After {args.cycles} rounds of opening and closing 100 hidden surfaces",
                    fmt_cycles(h_start, h_after),
                ),
            ]
        )
        json_out["hidden"] = {
            "start": h_start,
            "after_cycles": h_after,
            "low": h_low,
            "high": h_high,
        }

    width = max(len(name) for name, _ in rows)
    for name, value in rows:
        print(f"{name:<{width}}  {value}")
    if args.json:
        print(json.dumps(json_out))


if __name__ == "__main__":
    main()
