#!/usr/bin/env python3
# SPDX-License-Identifier: LicenseRef-PanCode-1.0
# SPDX-FileCopyrightText: 2026 Anthony Kougkas
"""Derive PanCode's non-ASCII glyph repertoire from source and verify embedded font coverage.

Scans every TypeScript string literal (single, double, and template literal text segments;
skipping comments and regex literals) under:
  - src/interactive/**
  - src/engine/**
  - every module under src/** whose path contains 'theme', 'brand', or 'glyph'

Also scans added Rust string and character literals in apps/panterm/patches/*.patch.
Private-use Rust icons must be present in the first (primary Nerd Font) face.

Checks every visible non-ASCII code point against the supplied TTF/OTF font files using a
zero-dependency pure-Python OpenType CMAP (format 4 + format 12) parser, and exits non-zero
if any code point has no embedded glyph.

Non-glyph code points excluded by Unicode category:
  - Cn (Unicode noncharacters such as U+FDD0/U+FDD1, used as in-band parser sentinels)
  - Cf (invisible format controls such as U+2063, zero-width non-rendering guards)
"""

from __future__ import annotations

import argparse
import json
import re
import struct
import sys
import unicodedata
from collections.abc import Iterator
from pathlib import Path

# Keywords after which `/` begins a regex literal rather than division.
REGEX_PRECEDING_KEYWORDS = frozenset({
    "return", "case", "throw", "in", "of", "typeof", "void", "delete",
    "new", "instanceof", "yield", "await", "else", "do",
})

# Keywords whose immediately following `(...)` header can precede a regex literal
# (e.g. `if (cond) /re/.test(x)`).
CONTROL_PAREN_KEYWORDS = frozenset({"if", "while", "for", "with"})

REGEX_PRECEDING_CHARS = frozenset("([{:;,=?&|+-*%^~<>")


def decode_js_escapes(raw: str) -> str:
    """Decode JS/TS escape sequences inside a string or template segment."""
    out: list[str] = []
    i = 0
    n = len(raw)
    while i < n:
        ch = raw[i]
        if ch != "\\" or i + 1 >= n:
            out.append(ch)
            i += 1
            continue
        i += 1
        esc = raw[i]
        if esc == "u":
            if i + 1 < n and raw[i + 1] == "{":
                end = raw.find("}", i + 2)
                if end != -1:
                    try:
                        out.append(chr(int(raw[i + 2 : end], 16)))
                        i = end + 1
                        continue
                    except ValueError:
                        pass
            elif i + 5 <= n:
                try:
                    out.append(chr(int(raw[i + 1 : i + 5], 16)))
                    i += 5
                    continue
                except ValueError:
                    pass
            out.append("u")
            i += 1
        elif esc == "x" and i + 3 <= n:
            try:
                out.append(chr(int(raw[i + 1 : i + 3], 16)))
                i += 3
                continue
            except ValueError:
                out.append("x")
                i += 1
        elif esc == "\n":
            i += 1
        elif esc == "\r":
            i += 2 if (i + 1 < n and raw[i + 1] == "\n") else 1
        elif esc in ("n", "r", "t", "b", "f", "v", "0"):
            i += 1
        else:
            out.append(esc)
            i += 1
    s = "".join(out)
    # Combine UTF-16 surrogate pairs produced by \uD8xx\uDCxx escapes.
    return s.encode("utf-16", "surrogatepass").decode("utf-16", "replace")


def extract_ts_string_literals(src: str) -> list[str]:
    """Lex TypeScript source and return decoded string / template literal segments."""
    results: list[str] = []
    n = len(src)
    i = 0
    # Track whether a `/` at the current position starts a regex literal.
    expect_regex = True
    # Track property access (`.` / `?.`) so `obj.in / 2` does not treat `in` as a keyword.
    after_dot = False
    # Track last identifier to detect control-flow `if (...)` / `while (...)` headers.
    last_keyword = ""
    # Stack of booleans for open `(`: True when the matching `)` closes a control header.
    paren_is_control_stack: list[bool] = []
    # Stack of brace depths for nested `${ ... }` inside template literals.
    template_brace_stack: list[int] = []
    brace_depth = 0

    def scan_template_from(pos: int) -> int:
        nonlocal brace_depth, expect_regex, after_dot, last_keyword
        start = pos
        while pos < n:
            c = src[pos]
            if c == "\\":
                pos += 2
                continue
            if c == "`":
                results.append(decode_js_escapes(src[start:pos]))
                expect_regex = False
                after_dot = False
                last_keyword = ""
                return pos + 1
            if c == "$" and pos + 1 < n and src[pos + 1] == "{":
                results.append(decode_js_escapes(src[start:pos]))
                template_brace_stack.append(brace_depth)
                brace_depth += 1
                expect_regex = True
                after_dot = False
                last_keyword = ""
                return pos + 2
            pos += 1
        return pos

    while i < n:
        c = src[i]

        # Whitespace
        if c in " \t\r\n\f\v":
            i += 1
            continue

        # Line comment
        if c == "/" and i + 1 < n and src[i + 1] == "/":
            j = src.find("\n", i + 2)
            i = n if j == -1 else j + 1
            continue

        # Block comment
        if c == "/" and i + 1 < n and src[i + 1] == "*":
            j = src.find("*/", i + 2)
            i = n if j == -1 else j + 2
            continue

        # Regex literal
        if c == "/" and expect_regex:
            i += 1
            in_class = False
            while i < n:
                rc = src[i]
                if rc == "\\":
                    i += 2
                    continue
                if rc == "[":
                    in_class = True
                elif rc == "]":
                    in_class = False
                elif rc == "/" and not in_class:
                    i += 1
                    while i < n and src[i].isalpha():
                        i += 1
                    break
                elif rc == "\n":
                    break
                i += 1
            expect_regex = False
            after_dot = False
            last_keyword = ""
            continue

        # Single or double quoted string
        if c in ("'", '"'):
            quote = c
            i += 1
            start = i
            while i < n and src[i] != quote:
                if src[i] == "\\":
                    i += 2
                elif src[i] == "\n":
                    break
                else:
                    i += 1
            results.append(decode_js_escapes(src[start:i]))
            if i < n and src[i] == quote:
                i += 1
            expect_regex = False
            after_dot = False
            last_keyword = ""
            continue

        # Template literal start
        if c == "`":
            i = scan_template_from(i + 1)
            continue

        # Braces (handle closing a template `${...}` expression)
        if c == "{":
            brace_depth += 1
            expect_regex = True
            after_dot = False
            last_keyword = ""
            i += 1
            continue
        if c == "}":
            brace_depth -= 1
            if template_brace_stack and template_brace_stack[-1] == brace_depth:
                template_brace_stack.pop()
                i = scan_template_from(i + 1)
                continue
            expect_regex = True
            after_dot = False
            last_keyword = ""
            i += 1
            continue

        # Identifiers / keywords
        if c.isalpha() or c in ("_", "$"):
            start = i
            i += 1
            while i < n and (src[i].isalnum() or src[i] in ("_", "$")):
                i += 1
            ident = src[start:i]
            if after_dot:
                expect_regex = False
                last_keyword = ""
            else:
                expect_regex = ident in REGEX_PRECEDING_KEYWORDS
                last_keyword = ident
            after_dot = False
            continue

        # Numbers
        if c.isdigit():
            i += 1
            while i < n and (src[i].isalnum() or src[i] in (".", "_")):
                i += 1
            expect_regex = False
            after_dot = False
            last_keyword = ""
            continue

        # Parentheses (distinguish `if (cond) /re/` from `(a + b) / 2`)
        if c == "(":
            paren_is_control_stack.append(last_keyword in CONTROL_PAREN_KEYWORDS)
            expect_regex = True
            after_dot = False
            last_keyword = ""
            i += 1
            continue
        if c == ")":
            is_control = paren_is_control_stack.pop() if paren_is_control_stack else False
            expect_regex = is_control
            after_dot = False
            last_keyword = ""
            i += 1
            continue

        # Update operators `++` and `--`:
        #   - Postfix (`x++ / 2`, `a[0]-- / 2`): expect_regex was False -> stays False (`/` is division).
        #   - Prefix (`++x`, `--x`): expect_regex was True -> stays True.
        if c in ("+", "-") and i + 1 < n and src[i + 1] == c:
            after_dot = False
            last_keyword = ""
            i += 2
            continue

        # Inequality (`!=`, `!==`) expects an expression; standalone `!` preserves expect_regex
        # so prefix `!flag` / `!/re/` keeps True while TS postfix non-null `x! / 2` keeps False.
        if c == "!":
            after_dot = False
            last_keyword = ""
            if i + 1 < n and src[i + 1] == "=":
                expect_regex = True
                i += 3 if (i + 2 < n and src[i + 2] == "=") else 2
            else:
                i += 1
            continue

        # Optional chaining `?.` (unless followed by a digit, e.g. `a ? .5 : 1`)
        if c == "?" and i + 1 < n and src[i + 1] == "." and not (i + 2 < n and src[i + 2].isdigit()):
            expect_regex = False
            after_dot = True
            last_keyword = ""
            i += 2
            continue

        # Dot / spread (`...` sets expect_regex = True; `.` sets after_dot = True)
        if c == ".":
            last_keyword = ""
            if i + 2 < n and src[i + 1] == "." and src[i + 2] == ".":
                expect_regex = True
                after_dot = False
                i += 3
            else:
                expect_regex = False
                after_dot = True
                i += 1
            continue

        # Arrow `=>`
        if c == "=" and i + 1 < n and src[i + 1] == ">":
            expect_regex = True
            after_dot = False
            last_keyword = ""
            i += 2
            continue

        # Remaining single-character punctuation (including `/` division when expect_regex is False)
        after_dot = False
        last_keyword = ""
        if c == "]":
            expect_regex = False
        elif c == "/" or c in REGEX_PRECEDING_CHARS:
            expect_regex = True
        else:
            expect_regex = False
        i += 1

    return results


# A bare apostrophe can introduce a lifetime or loop label, not just a char.
RUST_LITERAL = re.compile(r"""(?:[bc]?r(#*))?"|'(?:\\(?:u\{[\da-fA-F_]+\}|x..|.)|[^'\\])'""")
RUST_UNICODE = re.compile(r"\\u\{([\da-fA-F_]+)\}")


def rust_patch_glyphs(path: Path) -> Iterator[tuple[int, int]]:
    """Yield (patch line, code point) from the added side of Rust hunks.

    Context advances the lexer too: additions can be inside multiline strings
    or nested block comments. Never decode escapes inside raw strings.
    """
    rust = False
    depth = 0
    end = None
    raw = False
    for number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        if line.startswith("diff --git "):
            rust = False
        elif line.startswith("+++ "):
            rust = line[4:].split("\t", 1)[0].endswith(".rs")
        elif line.startswith("@@ "):
            depth, end = 0, None
        if not rust or not line.startswith(("+", " ")) or line.startswith("+++"):
            continue
        added = line.startswith("+")
        i = 1
        while i < len(line):
            if depth:
                if line.startswith("/*", i):
                    depth += 1
                    i += 2
                elif line.startswith("*/", i):
                    depth -= 1
                    i += 2
                else:
                    i += 1
            elif end is not None:
                if line.startswith(end, i):
                    i += len(end)
                    end = None
                    continue
                if not raw and line[i] == "\\":
                    escape = RUST_UNICODE.match(line, i)
                    if not escape:
                        i += 2
                        continue
                    cp = int(escape[1].replace("_", ""), 16)
                    i = escape.end()
                else:
                    cp = ord(line[i])
                    i += 1
                if added and cp > 0x7F:
                    yield number, cp
            elif line.startswith("//", i):
                break
            elif line.startswith("/*", i):
                depth = 1
                i += 2
            elif literal := RUST_LITERAL.match(line, i):
                raw = literal[1] is not None
                end = '"' + literal[1] if raw else line[i]
                i = literal.end() if raw else i + 1
            else:
                i += 1


def read_ttf_cmap(path: Path) -> set[int]:
    """Parse OpenType/TrueType CMAP subtables (format 4 and format 12) with no external deps."""
    data = path.read_bytes()
    if len(data) < 12:
        raise ValueError(f"{path}: truncated font header")

    sfnt_version, num_tables = struct.unpack_from(">IH", data, 0)
    if sfnt_version not in (0x00010000, 0x4F54544F, 0x74727565):  # TTF / OTTO / true
        raise ValueError(f"{path}: unsupported sfnt version 0x{sfnt_version:08X}")

    cmap_offset = None
    for idx in range(num_tables):
        entry_off = 12 + idx * 16
        tag = data[entry_off : entry_off + 4]
        if tag == b"cmap":
            _, cmap_offset, _ = struct.unpack_from(">III", data, entry_off + 4)
            break
    if cmap_offset is None:
        raise ValueError(f"{path}: no cmap table")

    _, num_subtables = struct.unpack_from(">HH", data, cmap_offset)
    codepoints: set[int] = set()

    for idx in range(num_subtables):
        rec_off = cmap_offset + 4 + idx * 8
        platform_id, encoding_id, sub_rel = struct.unpack_from(">HHI", data, rec_off)
        # Only Unicode subtables (platform 0, or platform 3 with BMP/full Unicode encodings).
        if not (platform_id == 0 or (platform_id == 3 and encoding_id in (1, 10))):
            continue
        sub_off = cmap_offset + sub_rel
        fmt = struct.unpack_from(">H", data, sub_off)[0]

        if fmt == 4:
            seg_count_x2 = struct.unpack_from(">H", data, sub_off + 6)[0]
            seg_count = seg_count_x2 // 2
            end_codes_off = sub_off + 14
            start_codes_off = end_codes_off + seg_count_x2 + 2
            id_delta_off = start_codes_off + seg_count_x2
            id_range_off = id_delta_off + seg_count_x2
            for seg in range(seg_count):
                end_code = struct.unpack_from(">H", data, end_codes_off + seg * 2)[0]
                start_code = struct.unpack_from(">H", data, start_codes_off + seg * 2)[0]
                id_delta = struct.unpack_from(">h", data, id_delta_off + seg * 2)[0]
                range_off = struct.unpack_from(">H", data, id_range_off + seg * 2)[0]
                if start_code == 0xFFFF and end_code == 0xFFFF:
                    continue
                for cp in range(start_code, end_code + 1):
                    if range_off == 0:
                        gid = (cp + id_delta) & 0xFFFF
                    else:
                        glyph_addr = id_range_off + seg * 2 + range_off + (cp - start_code) * 2
                        raw_gid = struct.unpack_from(">H", data, glyph_addr)[0]
                        gid = 0 if raw_gid == 0 else (raw_gid + id_delta) & 0xFFFF
                    if gid != 0:
                        codepoints.add(cp)

        elif fmt == 12:
            num_groups = struct.unpack_from(">I", data, sub_off + 12)[0]
            grp_off = sub_off + 16
            for g in range(num_groups):
                start_cp, end_cp, start_gid = struct.unpack_from(">III", data, grp_off + g * 12)
                for cp in range(start_cp, end_cp + 1):
                    if start_gid + (cp - start_cp) != 0:
                        codepoints.add(cp)

    return codepoints


def collect_source_files(repo_root: Path) -> list[Path]:
    files: set[Path] = set()
    for rel_dir in ("src/interactive", "src/engine"):
        base = repo_root / rel_dir
        if base.is_dir():
            for p in base.rglob("*.ts"):
                files.add(p)
    src_root = repo_root / "src"
    if src_root.is_dir():
        for p in src_root.rglob("*.ts"):
            rel = str(p.relative_to(repo_root)).lower()
            if "theme" in rel or "brand" in rel or "glyph" in rel:
                files.add(p)
    return sorted(files)


def derive_repertoire(repo_root: Path) -> tuple[int, dict[int, list[str]], dict[int, list[str]]]:
    """Return (files_scanned, visible_glyphs, excluded_non_glyphs)."""
    files = collect_source_files(repo_root)
    raw: dict[int, set[str]] = {}
    for path in files:
        text = path.read_text(encoding="utf-8", errors="replace")
        rel = str(path.relative_to(repo_root))
        for literal in extract_ts_string_literals(text):
            for ch in literal:
                cp = ord(ch)
                if cp > 0x7F:
                    raw.setdefault(cp, set()).add(rel)

    visible: dict[int, list[str]] = {}
    excluded: dict[int, list[str]] = {}
    for cp in sorted(raw):
        cat = unicodedata.category(chr(cp))
        locs = sorted(raw[cp])
        if cat in ("Cn", "Cf"):
            excluded[cp] = locs
        else:
            visible[cp] = locs
    return len(files), visible, excluded


def main() -> int:
    script_dir = Path(__file__).resolve().parent
    repo_root_default = script_dir.parent.parent.parent

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--repo-root", "--repo",
        type=Path,
        default=repo_root_default,
        help="PanCode repository root",
    )
    parser.add_argument(
        "--font",
        action="append",
        type=Path,
        required=True,
        help="Embedded TTF/OTF font path (repeat for each embedded font)",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        help="Emit machine-readable summary JSON",
    )
    args = parser.parse_args()

    files_scanned, visible, excluded = derive_repertoire(args.repo_root)
    if files_scanned == 0:
        print(f"error: no source files found under {args.repo_root}/src", file=sys.stderr)
        return 1

    icons: set[int] = set()
    for path in sorted((args.repo_root / "apps/panterm/patches").glob("*.patch")):
        files_scanned += 1
        rel = path.relative_to(args.repo_root)
        for number, cp in rust_patch_glyphs(path):
            category = unicodedata.category(chr(cp))
            if category == "Co":
                icons.add(cp)
            target = excluded if category in ("Cn", "Cf") else visible
            locations = target.setdefault(cp, [])
            location = f"{rel}:{number}"
            if not locations or locations[-1] != location:
                locations.append(location)

    font_cmaps: list[tuple[str, set[int]]] = []
    combined: set[int] = set()
    for font_path in args.font:
        if not font_path.is_file():
            print(f"error: font not found: {font_path}", file=sys.stderr)
            return 1
        cmap = read_ttf_cmap(font_path)
        font_cmaps.append((font_path.name, cmap))
        combined |= cmap

    primary_name, primary_cmap = font_cmaps[0]
    primary_gaps = sorted(cp for cp in visible if cp not in primary_cmap)
    uncovered = sorted(cp for cp in visible if cp not in combined)
    missing_icons = sorted(icons - primary_cmap)

    if args.json:
        payload = {
            "files_scanned": files_scanned,
            "total_non_ascii": len(visible) + len(excluded),
            "visible_repertoire": len(visible),
            "excluded_non_glyph": [
                {
                    "codepoint": f"U+{cp:04X}",
                    "category": unicodedata.category(chr(cp)),
                    "name": unicodedata.name(chr(cp), "<unnamed>"),
                    "files": excluded[cp],
                }
                for cp in sorted(excluded)
            ],
            "primary_font": primary_name,
            "primary_gaps": [
                {
                    "codepoint": f"U+{cp:04X}",
                    "char": chr(cp),
                    "name": unicodedata.name(chr(cp), "<unnamed>"),
                    "covered_by": [name for name, cmap in font_cmaps if cp in cmap],
                    "files": visible[cp],
                }
                for cp in primary_gaps
            ],
            "uncovered": [f"U+{cp:04X}" for cp in uncovered],
            "missing_primary_icons": [f"U+{cp:04X}" for cp in missing_icons],
        }
        print(json.dumps(payload, indent=2, ensure_ascii=False))
    else:
        print(
            f"glyph repertoire: {len(visible)} visible code points "
            f"(+{len(excluded)} non-glyph Cn/Cf excluded) across {files_scanned} files"
        )
        print(f"primary font ({primary_name}): {len(primary_gaps)} gaps")
        for cp in primary_gaps:
            providers = [name for name, cmap in font_cmaps if cp in cmap]
            status = ", ".join(providers) if providers else "MISSING"
            print(f"  U+{cp:04X} ({chr(cp)}) {unicodedata.name(chr(cp), '<unnamed>')} -> {status}")
        for cp in sorted(set(uncovered) | set(missing_icons)):
            required = f"primary font {primary_name}" if cp in icons else "embedded fonts"
            for location in visible[cp]:
                print(f"FAIL: {location}: U+{cp:04X} missing from {required}", file=sys.stderr)
        if not (uncovered or missing_icons):
            print(f"PASS: all {len(visible)} visible code points covered by embedded fonts")

    return 1 if uncovered or missing_icons else 0


if __name__ == "__main__":
    raise SystemExit(main())
