#!/usr/bin/env python3
# SPDX-License-Identifier: LicenseRef-PanCode-1.0
# SPDX-FileCopyrightText: 2026 Anthony Kougkas
"""Generate and verify PanTerm's macOS .icns bundle icon from apps/panterm/brand/panterm-512.png.

Pure Python standard library implementation (zero third-party dependencies):
reuses the premultiplied-alpha Lanczos-3 PNG resampler from
apps/panterm/scripts/generate-icons.py and writes an Apple ICNS container
carrying PNG-encoded RGBA8 frames across 1x and Retina 2x sizes (16..512 px).

Usage:
  make-icns.py [--source PATH] --output PATH
  make-icns.py --verify PATH
"""

from __future__ import annotations

import argparse
import importlib.util
import struct
import sys
from pathlib import Path

# Standard macOS ICNS PNG icon types (macOS 10.7+ / Catalina 10.15+ / Big Sur 11+):
#   icp4 = 16x16 (16pt @1x)     ic11 = 32x32 (16pt @2x)
#   icp5 = 32x32 (32pt @1x)     ic12 = 64x64 (32pt @2x)
#   ic07 = 128x128 (128pt @1x)  ic13 = 256x256 (128pt @2x)
#   ic08 = 256x256 (256pt @1x)  ic14 = 512x512 (256pt @2x)
#   ic09 = 512x512 (512pt @1x)
ICNS_SLOTS: tuple[tuple[bytes, int], ...] = (
    (b"icp4", 16),
    (b"ic11", 32),
    (b"icp5", 32),
    (b"ic12", 64),
    (b"ic07", 128),
    (b"ic13", 256),
    (b"ic08", 256),
    (b"ic14", 512),
    (b"ic09", 512),
)


def _load_generate_icons(panterm_dir: Path):
    helper_path = panterm_dir / "scripts" / "generate-icons.py"
    spec = importlib.util.spec_from_file_location("panterm_generate_icons", helper_path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"failed to load icon helper: {helper_path}")
    mod = importlib.util.module_from_spec(spec)
    # Register in sys.modules before exec so @dataclass/NamedTuple typing lookups resolve.
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


def _icns_chunk(chunk_type: bytes, payload: bytes) -> bytes:
    if len(chunk_type) != 4:
        raise ValueError(f"invalid ICNS chunk type: {chunk_type!r}")
    return chunk_type + struct.pack(">I", 8 + len(payload)) + payload


def build_icns(source_png: Path, panterm_dir: Path) -> bytes:
    gen = _load_generate_icons(panterm_dir)
    src_w, src_h, src_rgba = gen.decode_png_rgba(source_png.read_bytes())
    if src_w < 512 or src_h < 512 or src_w != src_h:
        raise ValueError(f"source icon must be a square PNG >= 512x512, got {src_w}x{src_h}")

    png_by_size: dict[int, bytes] = {}
    for _, size in ICNS_SLOTS:
        if size not in png_by_size:
            resized = gen.resize_rgba_lanczos3(src_w, src_h, src_rgba, size, size)
            png_by_size[size] = gen.encode_png_rgba(size, size, resized)

    body = b"".join(_icns_chunk(slot, png_by_size[size]) for slot, size in ICNS_SLOTS)
    return _icns_chunk(b"icns", body)


def verify_icns(icns_path: Path, panterm_dir: Path) -> None:
    gen = _load_generate_icons(panterm_dir)
    data = icns_path.read_bytes()
    if len(data) < 8:
        raise ValueError(f"{icns_path}: file too short ({len(data)} bytes)")
    magic, total_len = struct.unpack_from(">4sI", data, 0)
    if magic != b"icns":
        raise ValueError(f"{icns_path}: bad magic {magic!r} (expected b'icns')")
    if total_len != len(data):
        raise ValueError(f"{icns_path}: length mismatch (header={total_len}, actual={len(data)})")

    expected = dict(ICNS_SLOTS)
    found: set[bytes] = set()
    pos = 8
    while pos < len(data):
        if pos + 8 > len(data):
            raise ValueError(f"{icns_path}: truncated chunk header at offset {pos}")
        ctype, clen = struct.unpack_from(">4sI", data, pos)
        if clen < 8 or pos + clen > len(data):
            raise ValueError(f"{icns_path}: invalid chunk length {clen} for {ctype!r} at offset {pos}")
        payload = data[pos + 8 : pos + clen]
        pos += clen

        if ctype not in expected:
            raise ValueError(f"{icns_path}: unexpected ICNS chunk {ctype!r}")
        if ctype in found:
            raise ValueError(f"{icns_path}: duplicate ICNS chunk {ctype!r}")
        info = gen.decode_png_info(payload)
        dim = expected[ctype]
        if (info.width, info.height, info.bit_depth, info.color_type) != (dim, dim, 8, 6):
            raise ValueError(
                f"{icns_path}: chunk {ctype!r} PNG header {(info.width, info.height, info.bit_depth, info.color_type)} "
                f"!= expected {(dim, dim, 8, 6)}"
            )
        found.add(ctype)

    missing = [slot.decode("ascii") for slot, _ in ICNS_SLOTS if slot not in found]
    if missing:
        raise ValueError(f"{icns_path}: missing ICNS chunk(s): {', '.join(missing)}")


def main() -> int:
    script_dir = Path(__file__).resolve().parent
    panterm_dir = script_dir.parent

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--source",
        type=Path,
        default=panterm_dir / "brand" / "panterm-512.png",
        help="Source 512x512 RGBA PNG (default: apps/panterm/brand/panterm-512.png)",
    )
    parser.add_argument(
        "--output",
        type=Path,
        help="Destination path for generated panterm.icns",
    )
    parser.add_argument(
        "--verify",
        type=Path,
        help="Verify an existing .icns file instead of writing",
    )
    args = parser.parse_args()

    if args.verify is not None:
        if not args.verify.is_file():
            print(f"error: icns file not found: {args.verify}", file=sys.stderr)
            return 1
        verify_icns(args.verify, panterm_dir)
        print(f"ok {args.verify} ({args.verify.stat().st_size} bytes, {len(ICNS_SLOTS)} PNG slots verified)")
        return 0

    if args.output is None:
        parser.error("either --output or --verify is required")
    if not args.source.is_file():
        print(f"error: source icon not found: {args.source}", file=sys.stderr)
        return 1

    icns_bytes = build_icns(args.source, panterm_dir)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_bytes(icns_bytes)
    verify_icns(args.output, panterm_dir)
    print(f"wrote {args.output} ({len(icns_bytes)} bytes, {len(ICNS_SLOTS)} PNG slots)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
