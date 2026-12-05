"""Check, read-only, that an analysis project folder is ready: one line per check with the fix for each OS.

    uv run --no-project --offline --python 3 python <base_dir>/scripts/check_workspace.py [folder]

Standard library only, so it runs before .venv exists; it never syncs, installs or downloads. Exit status 1 when a
required check fails. Static PNG export (Kaleido and Chrome) is checked by the charts skill's
`plotly_chart.py --check-env`.
"""

import os
import shutil
import subprocess
import sys
import urllib.request
from pathlib import Path

UV_FIX = (
    "macOS/Linux: curl -LsSf https://astral.sh/uv/install.sh | sh (or brew install uv); "
    'Windows: powershell -ExecutionPolicy ByPass -c "irm https://astral.sh/uv/install.ps1 | iex"'
)
SYNC_FIX = "any OS: uv sync in this folder (generates uv.lock and downloads from pypi.org once)"


def run(*cmd, cwd=None):
    try:
        done = subprocess.run([str(part) for part in cmd], cwd=cwd, capture_output=True, text=True, timeout=120)
    except (OSError, subprocess.TimeoutExpired) as exc:
        return 1, str(exc)
    return done.returncode, (done.stdout + done.stderr).strip()


def line(passed, name, good, bad, fix, miss="FAIL"):
    return ("OK", name, good, "") if passed else (miss, name, bad, fix)


def checks(root):
    uv, uvx = shutil.which("uv"), shutil.which("uvx")
    venv_python = root / ".venv" / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
    pin_file = root / ".python-version"
    pin = pin_file.read_text(encoding="utf-8").strip() if pin_file.is_file() else ""
    yield line(uv, "uv", f"{run(uv, '--version')[1]} at {uv}" if uv else "", "uv is not on PATH", UV_FIX)
    if not pin or not (root / "pyproject.toml").is_file():
        yield line(False, "project", "", f"no .python-version or pyproject.toml in {root}", "copy the analysis-project assets here first")
    elif uv:
        code, out = run(uv, "python", "find", pin, "--no-python-downloads", cwd=root)
        yield line(code == 0, "python", f"pinned {pin} at {out.splitlines()[-1] if out else ''}",
                   f"pinned Python {pin} is not installed", f"any OS: uv python install {pin}")
    if not venv_python.is_file():
        yield line(False, ".venv", "", "no .venv yet, so no Jupyter kernel either", SYNC_FIX)
    elif uv:
        if (root / "uv.lock").is_file():
            code = run(uv, "sync", "--check", "--frozen", "--inexact", "--offline", cwd=root)[0]
            yield line(code == 0, ".venv", ".venv matches uv.lock", ".venv differs from uv.lock", SYNC_FIX)
        else:
            yield line(False, "uv.lock", "", "no uv.lock yet", SYNC_FIX)
        code = run(venv_python, "-c", "import ipykernel, jupyter_core")[0]
        yield line(code == 0, "jupyter", "ipykernel and jupyter in .venv", "ipykernel or jupyter missing from .venv", SYNC_FIX)
    yield line(uvx, "uvx", f"uvx at {uvx}", "uvx is not on PATH, so the duckdb and excel MCP servers cannot start",
               f"uvx ships with uv; {UV_FIX}")
    try:
        with urllib.request.urlopen(urllib.request.Request("https://pypi.org/simple/", method="HEAD"), timeout=8):
            reached = True
    except Exception:  # any failure means a sync or a first uvx launch cannot download
        reached = False
    yield line(reached, "pypi.org", "pypi.org reachable", "pypi.org unreachable",
               "needed only for the first uv sync and uvx launch; inside PanCode allow the pypi egress preset when "
               "asked, or run uv sync in your own terminal; behind a proxy set HTTPS_PROXY (any OS)", miss="WARN")


def main():
    root = Path(sys.argv[1] if len(sys.argv) > 1 else ".").resolve()
    results = list(checks(root))
    for status, name, detail, fix in results:
        print(f"{status:4}  {name:8}  {detail}" + (f"  | fix: {fix}" if fix else ""))
    counts = {status: sum(result[0] == status for result in results) for status in ("OK", "WARN", "FAIL")}
    print(", ".join(f"{n} {status.lower()}" for status, n in counts.items()) + f" in {root}")
    return 1 if counts["FAIL"] else 0


if __name__ == "__main__":
    sys.exit(main())
