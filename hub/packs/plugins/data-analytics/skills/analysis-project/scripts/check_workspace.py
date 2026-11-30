"""Check, read-only, that an analysis project folder is ready to run.

Prints one line per check (uv, pinned Python, .venv against uv.lock, Jupyter kernel, Chrome for Kaleido PNG export,
uvx for the MCP servers, pypi.org reachability) with the fix for macOS, Windows and Linux. It never syncs, installs,
downloads or writes. Standard library only, so it runs before the project environment exists:

    uv run --no-project --offline --python 3 python <base_dir>/scripts/check_workspace.py [folder]

Exit status 1 when any required check fails; optional checks only warn.
"""

from __future__ import annotations

import argparse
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
SYNC_FIX = "all platforms: uv sync --frozen in the folder (needs pypi.org once)"
ASSETS_FIX = "copy the analysis-project assets into this folder first"
CHROME_FIX = (
    "optional, HTML charts work without it; uv sync --frozen --extra export, then "
    "macOS: brew install --cask google-chrome; Windows: winget install Google.Chrome; "
    "Linux: install google-chrome or chromium from your distribution; any platform: uv run plotly_get_chrome"
)
PYPI_FIX = (
    "only the first uv sync and the first uvx MCP launch need it; inside PanCode, allow pypi.org when PanCode asks "
    "or run uv sync in your own terminal; behind a proxy set HTTPS_PROXY (all platforms)"
)
CHROME_NAMES = ("google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "chrome", "msedge")
CHROME_PATHS = (
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    *(
        os.path.join(os.environ[key], "Google/Chrome/Application/chrome.exe")
        for key in ("PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA")
        if os.environ.get(key)
    ),
)

Result = tuple[str, str, str]


def run(*cmd: str | Path, cwd: Path | None = None) -> tuple[int, str]:
    try:
        done = subprocess.run([str(part) for part in cmd], cwd=cwd, capture_output=True, text=True, timeout=120)
    except (OSError, subprocess.TimeoutExpired) as exc:
        return 1, str(exc)
    return done.returncode, (done.stdout + done.stderr).strip()


def venv_python(root: Path) -> Path:
    return root / ".venv" / ("Scripts/python.exe" if os.name == "nt" else "bin/python")


def check_uv(root: Path) -> Result:
    uv = shutil.which("uv")
    if not uv:
        return "fail", "uv is not on PATH", UV_FIX
    return "ok", f"{run(uv, '--version')[1]} at {uv}", ""


def check_python(root: Path) -> Result:
    pin_file = root / ".python-version"
    if not pin_file.is_file():
        return "fail", f"no .python-version in {root}", ASSETS_FIX
    pin = pin_file.read_text(encoding="utf-8").strip()
    if not shutil.which("uv"):
        return "fail", f"pinned Python {pin}, but uv is missing to find it", UV_FIX
    code, out = run("uv", "python", "find", pin, "--no-python-downloads", cwd=root)
    if code != 0:
        return "fail", f"pinned Python {pin} is not installed", f"all platforms: uv python install {pin}"
    return "ok", f"pinned Python {pin} at {out.splitlines()[-1]}", ""


def check_venv(root: Path) -> Result:
    if not (root / "uv.lock").is_file():
        return "fail", "no uv.lock in the folder", ASSETS_FIX
    if not venv_python(root).is_file():
        return "fail", "no .venv yet", SYNC_FIX
    if not shutil.which("uv"):
        return "fail", ".venv exists, but uv is missing to compare it with uv.lock", UV_FIX
    code, out = run("uv", "sync", "--check", "--frozen", "--inexact", "--offline", cwd=root)
    if code != 0:
        changes = sum(1 for line in out.splitlines() if line.lstrip()[:2] in ("+ ", "- "))
        return "fail", f".venv differs from uv.lock ({changes} package changes)", SYNC_FIX
    return "ok", ".venv matches uv.lock", ""


def check_kernel(root: Path) -> Result:
    python = venv_python(root)
    if not python.is_file():
        return "fail", "no .venv, so no Jupyter kernel", SYNC_FIX
    code, out = run(python, "-c", "import ipykernel, jupyter_core, sys; print(sys.version.split()[0])")
    if code != 0:
        return "fail", "ipykernel or jupyter is missing from .venv", SYNC_FIX
    return "ok", f"ipykernel and jupyter in .venv (Python {out})", ""


def find_chrome(root: Path) -> str | None:
    for key in ("BROWSER_PATH", "CHROME_PATH", "GOOGLE_CHROME_BIN"):
        if os.environ.get(key) and Path(os.environ[key]).is_file():
            return os.environ[key]
    for name in CHROME_NAMES:
        if hit := shutil.which(name):
            return hit
    for path in CHROME_PATHS:
        if Path(path).is_file():
            return path
    # A Chrome that kaleido or plotly_get_chrome downloaded lives where choreographer looks.
    python = venv_python(root)
    if python.is_file():
        code, out = run(python, "-c", "from choreographer.browsers.chromium import Chromium as C; print(C.find_browser() or '')")
        if code == 0 and out:
            return out.splitlines()[-1]
    return None


def check_png_export(root: Path) -> Result:
    python = venv_python(root)
    kaleido = python.is_file() and run(python, "-c", "import kaleido")[0] == 0
    chrome = find_chrome(root)
    if kaleido and chrome:
        return "ok", f"kaleido in .venv, Chrome at {chrome}", ""
    missing = [name for name, there in (("kaleido (export extra)", kaleido), ("Chrome or Chromium", chrome)) if not there]
    return "warn", f"static PNG export off: no {' and no '.join(missing)}", CHROME_FIX


def check_uvx(root: Path) -> Result:
    uvx = shutil.which("uvx")
    if not uvx:
        return "fail", "uvx is not on PATH, so the duckdb and excel MCP servers cannot start", f"uvx ships with uv; {UV_FIX}"
    return "ok", f"uvx at {uvx}", ""


def check_pypi(root: Path) -> Result:
    try:
        with urllib.request.urlopen(urllib.request.Request("https://pypi.org/simple/", method="HEAD"), timeout=8):
            return "ok", "pypi.org reachable", ""
    except Exception as exc:  # any failure means a sync or first uvx launch cannot download
        return "warn", f"pypi.org unreachable ({type(exc).__name__})", PYPI_FIX


CHECKS = (
    ("uv", check_uv),
    ("python", check_python),
    (".venv", check_venv),
    ("jupyter", check_kernel),
    ("png-export", check_png_export),
    ("uvx", check_uvx),
    ("pypi.org", check_pypi),
)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("folder", nargs="?", type=Path, default=Path.cwd(), help="project folder (default: current)")
    root = parser.parse_args().folder.resolve()
    counts = {"ok": 0, "warn": 0, "fail": 0}
    for name, check in CHECKS:
        status, detail, fix = check(root)
        counts[status] += 1
        print(f"{status.upper():4}  {name:10}  {detail}" + (f"  | fix: {fix}" if fix else ""))
    print(f"{counts['ok']} ok, {counts['warn']} warn, {counts['fail']} fail in {root}")
    return 1 if counts["fail"] else 0


if __name__ == "__main__":
    sys.exit(main())
