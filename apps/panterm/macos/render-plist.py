#!/usr/bin/env python3
# SPDX-License-Identifier: LicenseRef-PanCode-1.0
# SPDX-FileCopyrightText: 2026 Anthony Kougkas
"""Render and validate PanTerm.app/Contents/Info.plist from apps/panterm/brand/Info.plist.

Substitutes {{PANTERM_VERSION}} from apps/panterm/upstream.lock, assigns
PanTerm.app its internal bundle identifier (dev.pancode.PanTerm) while keeping
user-visible CFBundleDisplayName and CFBundleName as PanCode (the bundle lives
hidden under <data>/tools/panterm/<version>/bundle.noindex/PanTerm.app so only
~/Applications/PanCode.app appears in Spotlight, Launchpad and Finder), writes
Apple-compliant CFBundleShortVersionString (e.g. 0.5.32) and CFBundleVersion
(e.g. 0.5.32.1), drops LSRequiresNativeExecution so the x64 bundle remains
runnable under Rosetta, sets LSMinimumSystemVersion for the target architecture,
and parses the result with plistlib to guarantee well-formed Apple PropertyList XML.

Usage:
  render-plist.py --template PATH --lock PATH --min-os VERSION --output PATH
"""

from __future__ import annotations

import argparse
import plistlib
import re
import sys
import tomllib
from pathlib import Path

PANTERM_BUNDLE_ID = "dev.pancode.PanTerm"
PANTERM_DISPLAY_NAME = "PanCode"


def split_bundle_versions(panterm_version: str) -> tuple[str, str]:
    """Convert `<major>.<minor>.<patch>[-<rev>]` to Apple plist (short, bundle) versions."""
    m = re.fullmatch(r"([0-9]+\.[0-9]+\.[0-9]+)(?:-([0-9]+))?", panterm_version)
    if m is None:
        raise ValueError(
            f"unsupported [panterm].version format for macOS plist: {panterm_version!r} "
            "(expected <major>.<minor>.<patch> or <major>.<minor>.<patch>-<rev>)"
        )
    short_version = m.group(1)
    rev = m.group(2)
    bundle_version = f"{short_version}.{rev}" if rev is not None else short_version
    return short_version, bundle_version


def render_plist(template_path: Path, lock_path: Path, min_os: str) -> bytes:
    with lock_path.open("rb") as f:
        lock = tomllib.load(f)

    version = str(lock["panterm"]["version"]).strip()
    window_title = str(lock["panterm"]["window_title"]).strip()
    if not version:
        raise ValueError(f"missing [panterm].version in {lock_path}")
    if not window_title:
        raise ValueError(f"missing [panterm].window_title in {lock_path}")
    if not re.fullmatch(r"[0-9]+(?:\.[0-9]+)+", min_os):
        raise ValueError(f"invalid --min-os value: {min_os!r}")
    short_version, bundle_version = split_bundle_versions(version)

    raw_text = template_path.read_text(encoding="utf-8")
    rendered_text = raw_text.replace("{{PANTERM_VERSION}}", version)
    leftover = re.findall(r"\{\{[^}]+\}\}", rendered_text)
    if leftover:
        raise ValueError(f"unsubstituted template placeholder(s) in {template_path}: {leftover}")

    plist = plistlib.loads(rendered_text.encode("utf-8"))
    if not isinstance(plist, dict):
        raise ValueError(f"{template_path} did not parse to a plist <dict>")

    plist["CFBundleIdentifier"] = PANTERM_BUNDLE_ID
    plist["CFBundleDisplayName"] = PANTERM_DISPLAY_NAME
    plist["CFBundleName"] = window_title
    plist["CFBundleGetInfoString"] = window_title
    plist["CFBundleExecutable"] = "panterm"
    plist["CFBundleIconFile"] = "PanCode.icns"
    plist["CFBundleShortVersionString"] = short_version
    plist["CFBundleVersion"] = bundle_version
    plist["LSMinimumSystemVersion"] = min_os
    plist["NSHumanReadableCopyright"] = f"{window_title}."
    # Drop LSRequiresNativeExecution so the darwin-x64 bundle can run under Rosetta 2 on Apple Silicon.
    plist.pop("LSRequiresNativeExecution", None)

    out_bytes = plistlib.dumps(plist, fmt=plistlib.FMT_XML, sort_keys=False)

    # Round-trip validation and identity invariants.
    parsed = plistlib.loads(out_bytes)
    if "LSRequiresNativeExecution" in parsed:
        raise ValueError("rendered Info.plist must not contain LSRequiresNativeExecution")
    if parsed.get("CFBundleShortVersionString") != short_version:
        raise ValueError(f"unexpected CFBundleShortVersionString: {parsed.get('CFBundleShortVersionString')!r}")
    if parsed.get("CFBundleVersion") != bundle_version:
        raise ValueError(f"unexpected CFBundleVersion: {parsed.get('CFBundleVersion')!r}")
    for key in (
        "CFBundleIdentifier",
        "CFBundleDisplayName",
        "CFBundleName",
        "CFBundleGetInfoString",
        "CFBundleExecutable",
        "CFBundleIconFile",
        "CFBundleShortVersionString",
        "CFBundleVersion",
        "LSMinimumSystemVersion",
        "NSHumanReadableCopyright",
    ):
        val = parsed.get(key)
        if not isinstance(val, str) or not val:
            raise ValueError(f"rendered Info.plist missing string key {key}")
        if "rio" in val.lower():
            raise ValueError(f"rendered Info.plist key {key} contains forbidden 'rio': {val!r}")
    for visible_key in (
        "CFBundleDisplayName",
        "CFBundleName",
        "CFBundleGetInfoString",
        "CFBundleIconFile",
        "NSHumanReadableCopyright",
    ):
        val = str(parsed.get(visible_key, "")).lower()
        if "panterm" in val or "herdr" in val:
            raise ValueError(f"user-visible Info.plist key {visible_key} leaks internal name: {parsed[visible_key]!r}")

    return out_bytes


def main() -> int:
    script_dir = Path(__file__).resolve().parent
    panterm_dir = script_dir.parent

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--template",
        type=Path,
        default=panterm_dir / "brand" / "Info.plist",
        help="Input Info.plist template (default: apps/panterm/brand/Info.plist)",
    )
    parser.add_argument(
        "--lock",
        type=Path,
        default=panterm_dir / "upstream.lock",
        help="Input upstream.lock (default: apps/panterm/upstream.lock)",
    )
    parser.add_argument(
        "--min-os",
        required=True,
        help="LSMinimumSystemVersion (e.g. 11.0 for arm64, 10.15.7 for x86_64)",
    )
    parser.add_argument(
        "--output",
        type=Path,
        required=True,
        help="Destination path for rendered Info.plist",
    )
    args = parser.parse_args()

    out_bytes = render_plist(args.template, args.lock, args.min_os)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_bytes(out_bytes)
    print(
        f"wrote {args.output} ({len(out_bytes)} bytes, "
        f"id={PANTERM_BUNDLE_ID}, display={PANTERM_DISPLAY_NAME}, min_os={args.min_os})"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
