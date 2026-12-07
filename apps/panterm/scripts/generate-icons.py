#!/usr/bin/env python3
"""Generate PanTerm brand icon files deterministically from assets/pancode-app-icon-512.png.

Produces:
  - panterm.ico: Windows multi-size icon with 8 32-bit BGRA DIB frames
    (16, 24, 32, 48, 64, 96, 128, 256), matching stock Rio's resource layout
    (8 RT_ICON + 1 RT_GROUP_ICON) and accepted by llvm-rc, Windows Explorer,
    and Rust image_rs.
  - panterm-512.png: normalized 512x512 RGBA PNG for Linux desktop / macOS packaging.

Usage:
  generate-icons.py [--source PATH] [--out-dir DIR] [--check]
"""

from __future__ import annotations

import argparse
import hashlib
import io
import struct
import sys
from pathlib import Path

from PIL import Image

# Exact 8 icon sizes embedded in stock Rio (16..256), yielding 8 RT_ICON entries
# and 1 RT_GROUP_ICON entry when compiled into the Windows PE resource table.
ICO_SIZES = (16, 24, 32, 48, 64, 96, 128, 256)


def encode_dib_frame(rgba: Image.Image) -> bytes:
    """Encode an RGBA square image as a 32-bit BGRA ICO DIB (BITMAPINFOHEADER + XOR + AND)."""
    w, h = rgba.size
    if w != h:
        raise ValueError(f"ICO frame must be square, got {w}x{h}")

    raw = rgba.tobytes("raw", "RGBA")
    # XOR mask: bottom-up BGRA scanlines.
    xor_rows = bytearray(w * h * 4)
    # AND mask: bottom-up 1-bpp mask, each row padded to a 4-byte boundary.
    and_stride = ((w + 31) // 32) * 4
    and_rows = bytearray(and_stride * h)

    for y in range(h):
        src_y = h - 1 - y
        src_row = src_y * w * 4
        dst_xor_row = y * w * 4
        dst_and_row = y * and_stride
        for x in range(w):
            si = src_row + x * 4
            r, g, b, a = raw[si], raw[si + 1], raw[si + 2], raw[si + 3]
            di = dst_xor_row + x * 4
            xor_rows[di] = b
            xor_rows[di + 1] = g
            xor_rows[di + 2] = r
            xor_rows[di + 3] = a
            if a == 0:
                and_rows[dst_and_row + (x >> 3)] |= 0x80 >> (x & 7)

    image_size = len(xor_rows) + len(and_rows)
    header = struct.pack(
        "<IIIHHIIIIII",
        40,          # biSize
        w,           # biWidth
        h * 2,       # biHeight (XOR + AND)
        1,           # biPlanes
        32,          # biBitCount
        0,           # biCompression (BI_RGB)
        image_size,  # biSizeImage
        0,           # biXPelsPerMeter
        0,           # biYPelsPerMeter
        0,           # biClrUsed
        0,           # biClrImportant
    )
    return header + bytes(xor_rows) + bytes(and_rows)


def build_ico(source_rgba: Image.Image) -> bytes:
    frames: list[tuple[int, bytes]] = []
    for size in ICO_SIZES:
        resized = source_rgba.resize((size, size), Image.Resampling.LANCZOS)
        frames.append((size, encode_dib_frame(resized)))

    count = len(frames)
    out = bytearray()
    out.extend(struct.pack("<HHH", 0, 1, count))
    offset = 6 + count * 16
    for size, data in frames:
        dim = 0 if size >= 256 else size
        out.extend(
            struct.pack(
                "<BBBBHHII",
                dim,         # bWidth
                dim,         # bHeight
                0,           # bColorCount
                0,           # bReserved
                1,           # wPlanes
                32,          # wBitCount
                len(data),   # dwBytesInRes
                offset,      # dwImageOffset
            )
        )
        offset += len(data)
    for _, data in frames:
        out.extend(data)
    return bytes(out)


def build_png512(source_rgba: Image.Image) -> bytes:
    img = source_rgba if source_rgba.size == (512, 512) else source_rgba.resize((512, 512), Image.Resampling.LANCZOS)
    buf = io.BytesIO()
    img.save(buf, format="PNG", optimize=True)
    return buf.getvalue()


def main() -> int:
    script_dir = Path(__file__).resolve().parent
    panterm_dir = script_dir.parent
    repo_root = panterm_dir.parent.parent

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--source",
        type=Path,
        default=repo_root / "assets" / "pancode-app-icon-512.png",
        help="Source PNG icon (default: assets/pancode-app-icon-512.png)",
    )
    parser.add_argument(
        "--out-dir",
        type=Path,
        default=panterm_dir / "brand",
        help="Output directory for generated icons (default: apps/panterm/brand)",
    )
    parser.add_argument(
        "--check",
        action="store_true",
        help="Verify existing files in --out-dir match freshly generated output without writing",
    )
    args = parser.parse_args()

    if not args.source.is_file():
        print(f"error: source icon not found: {args.source}", file=sys.stderr)
        return 1

    source_rgba = Image.open(args.source).convert("RGBA")
    expected = {
        "panterm.ico": build_ico(source_rgba),
        "panterm-512.png": build_png512(source_rgba),
    }

    if args.check:
        mismatches = []
        for name, data in expected.items():
            target = args.out_dir / name
            if not target.is_file() or target.read_bytes() != data:
                mismatches.append(str(target))
        if mismatches:
            print("error: generated icon mismatch (re-run generate-icons.py):", file=sys.stderr)
            for m in mismatches:
                print(f"  {m}", file=sys.stderr)
            return 1
        for name, data in expected.items():
            digest = hashlib.sha256(data).hexdigest()
            print(f"ok {name} ({len(data)} bytes, sha256={digest})")
        return 0

    args.out_dir.mkdir(parents=True, exist_ok=True)
    for name, data in expected.items():
        target = args.out_dir / name
        target.write_bytes(data)
        digest = hashlib.sha256(data).hexdigest()
        print(f"wrote {target} ({len(data)} bytes, sha256={digest})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
