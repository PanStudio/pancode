#!/usr/bin/env python3
# SPDX-License-Identifier: LicenseRef-PanCode-1.0
# SPDX-FileCopyrightText: 2026 Anthony Kougkas
"""Generate PanTerm brand icon files deterministically from assets/pancode-app-icon-512.png.

Pure Python standard library implementation (zero third-party dependencies):
decodes PNG (8-bit non-interlaced grayscale/RGB/palette/GA/RGBA), resamples
with separable premultiplied-alpha Lanczos-3, and emits:
  - panterm.ico: Windows multi-size icon with 8 32-bit BGRA DIB frames
    (16, 24, 32, 48, 64, 96, 128, 256), matching stock Rio's resource layout
    (8 RT_ICON + 1 RT_GROUP_ICON) and accepted by llvm-rc, Windows Explorer,
    and Rust image_rs.
  - panterm-512.png: normalized 512x512 8-bit RGBA PNG for Linux / macOS.

Usage:
  generate-icons.py [--source PATH] [--out-dir DIR] [--check]
"""

from __future__ import annotations

import argparse
import hashlib
import math
import struct
import sys
import zlib
from pathlib import Path

# Exact 8 icon sizes embedded in stock Rio (16..256), yielding 8 RT_ICON entries
# and 1 RT_GROUP_ICON entry when compiled into the Windows PE resource table.
ICO_SIZES = (16, 24, 32, 48, 64, 96, 128, 256)
PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"


def _paeth_predictor(a: int, b: int, c: int) -> int:
    p = a + b - c
    pa = abs(p - a)
    pb = abs(p - b)
    pc = abs(p - c)
    if pa <= pb and pa <= pc:
        return a
    if pb <= pc:
        return b
    return c


def decode_png_rgba(data: bytes) -> tuple[int, int, bytearray]:
    """Decode a standard non-interlaced 8-bit PNG into (width, height, rgba_bytes)."""
    if len(data) < 8 or data[:8] != PNG_SIGNATURE:
        raise ValueError("input is not a valid PNG file")

    width = height = bit_depth = color_type = 0
    palette: bytes | None = None
    trns: bytes | None = None
    idat_parts: list[bytes] = []

    pos = 8
    while pos + 12 <= len(data):
        length, ctype = struct.unpack_from(">I4s", data, pos)
        chunk_start = pos + 8
        chunk_end = chunk_start + length
        if chunk_end + 4 > len(data):
            raise ValueError(f"truncated PNG chunk {ctype!r}")
        chunk = data[chunk_start:chunk_end]
        expected_crc = struct.unpack_from(">I", data, chunk_end)[0]
        if (zlib.crc32(ctype + chunk) & 0xFFFFFFFF) != expected_crc:
            raise ValueError(f"CRC mismatch in PNG chunk {ctype!r}")
        pos = chunk_end + 4

        if ctype == b"IHDR":
            width, height, bit_depth, color_type, comp, flt, interlace = struct.unpack(">IIBBBBB", chunk)
            if comp != 0 or flt != 0 or interlace != 0:
                raise ValueError(f"unsupported PNG flags: comp={comp} flt={flt} interlace={interlace}")
            if bit_depth != 8:
                raise ValueError(f"unsupported PNG bit depth {bit_depth} (expected 8)")
        elif ctype == b"PLTE":
            palette = chunk
        elif ctype == b"tRNS":
            trns = chunk
        elif ctype == b"IDAT":
            idat_parts.append(chunk)
        elif ctype == b"IEND":
            break

    if width <= 0 or height <= 0 or not idat_parts:
        raise ValueError("PNG missing IHDR or IDAT data")

    bpp_map = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}
    if color_type not in bpp_map:
        raise ValueError(f"unsupported PNG color type {color_type}")
    bpp = bpp_map[color_type]
    stride = width * bpp

    raw = zlib.decompress(b"".join(idat_parts))
    expected_len = height * (1 + stride)
    if len(raw) != expected_len:
        raise ValueError(f"unexpected decompressed PNG size: {len(raw)} != {expected_len}")

    # Reconstruct unfiltered scanlines.
    prev = bytearray(stride)
    unfiltered = bytearray(height * stride)
    src_off = 0
    for y in range(height):
        ftype = raw[src_off]
        src_off += 1
        cur = bytearray(raw[src_off : src_off + stride])
        src_off += stride

        if ftype == 0:
            pass
        elif ftype == 1:  # Sub
            for x in range(bpp, stride):
                cur[x] = (cur[x] + cur[x - bpp]) & 0xFF
        elif ftype == 2:  # Up
            for x in range(stride):
                cur[x] = (cur[x] + prev[x]) & 0xFF
        elif ftype == 3:  # Average
            for x in range(stride):
                left = cur[x - bpp] if x >= bpp else 0
                cur[x] = (cur[x] + ((left + prev[x]) >> 1)) & 0xFF
        elif ftype == 4:  # Paeth
            for x in range(stride):
                left = cur[x - bpp] if x >= bpp else 0
                up = prev[x]
                up_left = prev[x - bpp] if x >= bpp else 0
                cur[x] = (cur[x] + _paeth_predictor(left, up, up_left)) & 0xFF
        else:
            raise ValueError(f"unsupported PNG filter type {ftype}")

        unfiltered[y * stride : (y + 1) * stride] = cur
        prev = cur

    # Convert to 8-bit RGBA.
    if color_type == 6:
        return width, height, unfiltered

    rgba = bytearray(width * height * 4)
    if color_type == 3:
        if palette is None:
            raise ValueError("indexed PNG missing PLTE chunk")
        num_entries = len(palette) // 3
        pal_rgba = [
            (
                palette[i * 3],
                palette[i * 3 + 1],
                palette[i * 3 + 2],
                trns[i] if (trns is not None and i < len(trns)) else 255,
            )
            for i in range(num_entries)
        ]
        for idx, p in enumerate(unfiltered):
            r, g, b, a = pal_rgba[p]
            di = idx * 4
            rgba[di] = r
            rgba[di + 1] = g
            rgba[di + 2] = b
            rgba[di + 3] = a
    elif color_type == 2:
        trns_rgb = struct.unpack(">HHH", trns) if (trns is not None and len(trns) == 6) else None
        for idx in range(width * height):
            si = idx * 3
            r, g, b = unfiltered[si], unfiltered[si + 1], unfiltered[si + 2]
            a = 0 if (trns_rgb is not None and (r, g, b) == trns_rgb) else 255
            di = idx * 4
            rgba[di] = r
            rgba[di + 1] = g
            rgba[di + 2] = b
            rgba[di + 3] = a
    elif color_type == 4:
        for idx in range(width * height):
            si = idx * 2
            v, a = unfiltered[si], unfiltered[si + 1]
            di = idx * 4
            rgba[di] = v
            rgba[di + 1] = v
            rgba[di + 2] = v
            rgba[di + 3] = a
    elif color_type == 0:
        trns_g = struct.unpack(">H", trns)[0] if (trns is not None and len(trns) == 2) else None
        for idx, v in enumerate(unfiltered):
            a = 0 if (trns_g is not None and v == trns_g) else 255
            di = idx * 4
            rgba[di] = v
            rgba[di + 1] = v
            rgba[di + 2] = v
            rgba[di + 3] = a

    return width, height, rgba


def _png_chunk(ctype: bytes, payload: bytes) -> bytes:
    return struct.pack(">I", len(payload)) + ctype + payload + struct.pack(">I", zlib.crc32(ctype + payload) & 0xFFFFFFFF)


def encode_png_rgba(width: int, height: int, rgba: bytes | bytearray) -> bytes:
    """Encode an 8-bit RGBA buffer into a deterministic canonical PNG."""
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    stride = width * 4
    # Filter type 1 (Sub) compresses flat/icon RGBA cleanly and deterministically.
    scanlines = bytearray(height * (1 + stride))
    dst = 0
    for y in range(height):
        row_start = y * stride
        scanlines[dst] = 1
        dst += 1
        scanlines[dst : dst + 4] = rgba[row_start : row_start + 4]
        for x in range(4, stride):
            scanlines[dst + x] = (rgba[row_start + x] - rgba[row_start + x - 4]) & 0xFF
        dst += stride

    compressed = zlib.compress(bytes(scanlines), level=9)
    return PNG_SIGNATURE + _png_chunk(b"IHDR", ihdr) + _png_chunk(b"IDAT", compressed) + _png_chunk(b"IEND", b"")


def _lanczos3_weights(src_len: int, dst_len: int) -> list[tuple[int, list[float]]]:
    """Precompute normalized Lanczos-3 1D resampling kernels (start_idx, weights) per output coordinate."""
    scale = src_len / dst_len
    filter_scale = scale if scale > 1.0 else 1.0
    radius = 3.0 * filter_scale
    inv_scale = 1.0 / filter_scale
    pi = math.pi
    sin = math.sin

    kernels: list[tuple[int, list[float]]] = []
    for out_i in range(dst_len):
        center = (out_i + 0.5) * scale - 0.5
        left = max(0, int(math.floor(center - radius)) + 1)
        right = min(src_len - 1, int(math.floor(center + radius)))
        weights: list[float] = []
        total = 0.0
        for src_i in range(left, right + 1):
            x = abs(src_i - center) * inv_scale
            if x == 0.0:
                w = 1.0
            elif x < 3.0:
                px = pi * x
                w = (sin(px) / px) * (sin(px / 3.0) / (px / 3.0))
            else:
                w = 0.0
            weights.append(w)
            total += w
        if total != 0.0:
            inv_total = 1.0 / total
            weights = [w * inv_total for w in weights]
        kernels.append((left, weights))
    return kernels


def resize_rgba_lanczos3(src_w: int, src_h: int, rgba: bytes | bytearray, dst_w: int, dst_h: int) -> bytearray:
    """Separable 2-pass premultiplied-alpha Lanczos-3 resampler (pure stdlib)."""
    if src_w == dst_w and src_h == dst_h:
        return bytearray(rgba)

    # Pre-split channels as premultiplied floats [0..255] so alpha edges never halo.
    n_src = src_w * src_h
    sr = [0.0] * n_src
    sg = [0.0] * n_src
    sb = [0.0] * n_src
    sa = [0.0] * n_src
    inv255 = 1.0 / 255.0
    for idx in range(n_src):
        p = idx * 4
        a = rgba[p + 3]
        if a == 255:
            sr[idx] = float(rgba[p])
            sg[idx] = float(rgba[p + 1])
            sb[idx] = float(rgba[p + 2])
            sa[idx] = 255.0
        elif a != 0:
            af = a * inv255
            sr[idx] = rgba[p] * af
            sg[idx] = rgba[p + 1] * af
            sb[idx] = rgba[p + 2] * af
            sa[idx] = float(a)

    # Pass 1: horizontal (src_w x src_h -> dst_w x src_h).
    hkernels = _lanczos3_weights(src_w, dst_w)
    n_tmp = dst_w * src_h
    tr = [0.0] * n_tmp
    tg = [0.0] * n_tmp
    tb = [0.0] * n_tmp
    ta = [0.0] * n_tmp
    for y in range(src_h):
        srow = y * src_w
        trow = y * dst_w
        for x in range(dst_w):
            left, weights = hkernels[x]
            ar = ag = ab = aa = 0.0
            si = srow + left
            for w in weights:
                ar += sr[si] * w
                ag += sg[si] * w
                ab += sb[si] * w
                aa += sa[si] * w
                si += 1
            di = trow + x
            tr[di] = ar
            tg[di] = ag
            tb[di] = ab
            ta[di] = aa

    # Pass 2: vertical (dst_w x src_h -> dst_w x dst_h), un-premultiply and clamp to u8.
    vkernels = _lanczos3_weights(src_h, dst_h)
    out = bytearray(dst_w * dst_h * 4)
    for y in range(dst_h):
        top, weights = vkernels[y]
        orow = y * dst_w * 4
        for x in range(dst_w):
            ar = ag = ab = aa = 0.0
            ti = top * dst_w + x
            for w in weights:
                ar += tr[ti] * w
                ag += tg[ti] * w
                ab += tb[ti] * w
                aa += ta[ti] * w
                ti += dst_w
            a_u8 = 0 if aa <= 0.5 else (255 if aa >= 254.5 else int(aa + 0.5))
            p = orow + x * 4
            if a_u8 == 0:
                continue
            if a_u8 < 255 and aa > 0.0:
                unpre = 255.0 / aa
                ar *= unpre
                ag *= unpre
                ab *= unpre
            out[p] = 0 if ar <= 0.5 else (255 if ar >= 254.5 else int(ar + 0.5))
            out[p + 1] = 0 if ag <= 0.5 else (255 if ag >= 254.5 else int(ag + 0.5))
            out[p + 2] = 0 if ab <= 0.5 else (255 if ab >= 254.5 else int(ab + 0.5))
            out[p + 3] = a_u8
    return out


def encode_dib_frame(size: int, rgba: bytes | bytearray) -> bytes:
    """Encode a square RGBA buffer as a 32-bit BGRA ICO DIB (BITMAPINFOHEADER + XOR + AND)."""
    w = h = size
    xor_rows = bytearray(w * h * 4)
    and_stride = ((w + 31) // 32) * 4
    and_rows = bytearray(and_stride * h)

    for y in range(h):
        src_y = h - 1 - y
        src_row = src_y * w * 4
        dst_xor_row = y * w * 4
        dst_and_row = y * and_stride
        for x in range(w):
            si = src_row + x * 4
            r, g, b, a = rgba[si], rgba[si + 1], rgba[si + 2], rgba[si + 3]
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


def build_ico(src_w: int, src_h: int, src_rgba: bytearray) -> bytes:
    frames: list[tuple[int, bytes]] = []
    for size in ICO_SIZES:
        resized = resize_rgba_lanczos3(src_w, src_h, src_rgba, size, size)
        frames.append((size, encode_dib_frame(size, resized)))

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


def build_png512(src_w: int, src_h: int, src_rgba: bytearray) -> bytes:
    rgba512 = resize_rgba_lanczos3(src_w, src_h, src_rgba, 512, 512)
    return encode_png_rgba(512, 512, rgba512)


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

    src_w, src_h, src_rgba = decode_png_rgba(args.source.read_bytes())
    expected = {
        "panterm.ico": build_ico(src_w, src_h, src_rgba),
        "panterm-512.png": build_png512(src_w, src_h, src_rgba),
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
