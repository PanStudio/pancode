#!/usr/bin/env python3
# SPDX-License-Identifier: LicenseRef-PanCode-1.0
# SPDX-FileCopyrightText: 2026 Anthony Kougkas
"""Pack verified PanTerm build directories into deterministic release archives.

Produces deterministic archives matching PanCode's PanTerm asset contract:
  - Linux x64:   `panterm-<version>-linux-x64.tar.gz` (USTAR `.tar.gz`,
                 members under `panterm/`: `panterm/panterm`, licences, `panterm/README.md`)
  - Windows x64: `panterm-<version>-win-x64.zip` (standard DEFLATE `.zip`,
                 members under `panterm/`: `panterm/panterm.exe`, `panterm/conpty.dll`,
                 `panterm/x64/OpenConsole.exe`, licences, `panterm/README.md`)

All archive metadata (member order, uid/gid, uname/gname, mtime, gzip header
mtime, permissions) is normalized so identical inputs yield byte-identical
archives. Binary headers (ELF x86_64 / PE x86_64) are checked before packing,
and each staged `.part` archive is re-read and verified byte-for-byte against
source binary SHA-256s BEFORE it is renamed to the final archive path or its
`.sha256` sidecar is written.

When `--write-sums` is passed, `SHA256SUMS` is written as a separate file
listing ONLY the archives verified during that invocation (repeatable
`--target` / `--input-dir` pairs pack multiple targets into one run).

Usage:
  python3 -S apps/panterm/scripts/pack-archive.py \
    --target <linux-x64|win-x64|x86_64-unknown-linux-gnu|x86_64-pc-windows-msvc> \
    --input-dir <dir> \
    [--target <...> --input-dir <...>] \
    --out-dir <dir> \
    [--mtime <unix-seconds>] [--write-sums] [--json]
"""

from __future__ import annotations

import argparse
import datetime
import gzip
import hashlib
import io
import json
import os
import struct
import sys
import tarfile
import tomllib
import zipfile
from pathlib import Path
from typing import NamedTuple

# Fixed default archive mtime (2026-01-01T00:00:00Z) so identical build bytes
# pack to identical archive SHA-256s across runs and machines.
DEFAULT_MTIME = 1767225600
TOP_PREFIX = "panterm"
USTAR_MAX_MTIME = 0o77777777777
ELF_CLASS_64 = 2
ELF_DATA_2LSB = 1
ELF_MACHINE_X86_64 = 62
PE_MACHINE_AMD64 = 0x8664


class TargetSpec(NamedTuple):
    triple: str
    platform: str
    archive_format: str  # "tar.gz" or "zip"
    required_files: tuple[tuple[str, int], ...]
    binary_members: tuple[str, ...]
    binary_magic: str  # "elf64" or "pe64"
    subdirs: tuple[str, ...]


TARGET_SPECS: dict[str, TargetSpec] = {
    "linux-x64": TargetSpec(
        triple="x86_64-unknown-linux-gnu",
        platform="linux-x64",
        archive_format="tar.gz",
        required_files=(
            ("panterm", 0o755),
            ("LICENSE", 0o644),
            ("LICENSE-DejaVu.txt", 0o644),
            ("LICENSE-JetBrainsMono.txt", 0o644),
            ("LICENSE-NerdFonts.txt", 0o644),
            ("NOTICE-NerdFonts-Components.txt", 0o644),
        ),
        binary_members=("panterm",),
        binary_magic="elf64",
        subdirs=(),
    ),
    "win-x64": TargetSpec(
        triple="x86_64-pc-windows-msvc",
        platform="win-x64",
        archive_format="zip",
        required_files=(
            ("panterm.exe", 0o755),
            ("conpty.dll", 0o644),
            ("x64/OpenConsole.exe", 0o755),
            ("LICENSE", 0o644),
            ("LICENSE-ConPTY.txt", 0o644),
            ("LICENSE-DejaVu.txt", 0o644),
            ("LICENSE-JetBrainsMono.txt", 0o644),
            ("LICENSE-NerdFonts.txt", 0o644),
            ("NOTICE-NerdFonts-Components.txt", 0o644),
        ),
        binary_members=("panterm.exe", "conpty.dll", "x64/OpenConsole.exe"),
        binary_magic="pe64",
        subdirs=("x64",),
    ),
}

TARGET_ALIASES: dict[str, str] = {
    "linux-x64": "linux-x64",
    "x86_64-unknown-linux-gnu": "linux-x64",
    "win-x64": "win-x64",
    "x86_64-pc-windows-msvc": "win-x64",
}


def die(message: str) -> None:
    print(f"panterm pack: error: {message}", file=sys.stderr)
    raise SystemExit(1)


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def assert_outside_repo(path: Path, repo_root: Path, label: str) -> None:
    resolved = path.resolve()
    repo_resolved = repo_root.resolve()
    if resolved == Path("/"):
        die(f"{label} must not be /")
    if resolved == repo_resolved or repo_resolved in resolved.parents:
        die(f"{label} must be outside the repository ({repo_resolved}): {resolved}")
    if resolved in repo_resolved.parents:
        die(f"repository checkout ({repo_resolved}) must not be inside {label} ({resolved})")


def verify_binary_magic(path: Path, expected_magic: str) -> None:
    size = path.stat().st_size
    if expected_magic == "elf64":
        if size < 20:
            die(f"binary is too small to be a 64-bit ELF executable: {path}")
        with path.open("rb") as f:
            hdr = f.read(20)
        if hdr[:4] != b"\x7fELF":
            die(f"binary lacks ELF magic (\\x7fELF): {path}")
        if hdr[4] != ELF_CLASS_64 or hdr[5] != ELF_DATA_2LSB:
            die(f"binary is not 64-bit little-endian ELF: {path}")
        machine = struct.unpack_from("<H", hdr, 18)[0]
        if machine != ELF_MACHINE_X86_64:
            die(f"ELF binary is not x86_64 (e_machine={machine}): {path}")
    elif expected_magic == "pe64":
        if size < 64:
            die(f"binary is too small to be a Windows PE executable: {path}")
        with path.open("rb") as f:
            dos = f.read(64)
            if dos[:2] != b"MZ":
                die(f"Windows binary lacks MZ header magic: {path}")
            pe_offset = struct.unpack_from("<I", dos, 0x3C)[0]
            if pe_offset + 6 > size:
                die(f"Windows binary has out-of-range PE header offset ({pe_offset}): {path}")
            f.seek(pe_offset)
            pe_hdr = f.read(6)
        if pe_hdr[:4] != b"PE\x00\x00":
            die(f"Windows binary lacks PE\\0\\0 signature at offset {pe_offset}: {path}")
        machine = struct.unpack_from("<H", pe_hdr, 4)[0]
        if machine != PE_MACHINE_AMD64:
            die(f"Windows PE binary is not x86_64 (machine=0x{machine:04x}): {path}")
    else:
        die(f"unknown binary magic rule: {expected_magic}")


def validate_mtime(mtime: int, archive_format: str) -> tuple[int, int, int, int, int, int] | None:
    if archive_format == "tar.gz":
        if mtime < 0 or mtime > USTAR_MAX_MTIME:
            die(f"--mtime {mtime} is outside USTAR tar range (0..{USTAR_MAX_MTIME})")
        return None
    if archive_format == "zip":
        try:
            dt = datetime.datetime.fromtimestamp(mtime, tz=datetime.timezone.utc)
        except (OverflowError, OSError, ValueError):
            die(f"--mtime {mtime} is outside ZIP DOS timestamp range (1980-01-01..2107-12-31 UTC)")
        if dt.year < 1980 or dt.year > 2107:
            die(
                f"--mtime {mtime} ({dt.strftime('%Y-%m-%dT%H:%M:%SZ')}) is outside ZIP DOS "
                "timestamp range (1980-01-01..2107-12-31 UTC)"
            )
        return (dt.year, dt.month, dt.day, dt.hour, dt.minute, dt.second)
    die(f"unsupported archive format: {archive_format}")


def render_archive_readme(lock: dict, spec: TargetSpec) -> bytes:
    version = lock["panterm"]["version"]
    glibc_floor = lock["linux"]["glibc_floor"]
    upstream_tag = lock["upstream"]["tag"]
    upstream_sha = lock["upstream"]["sha"]
    conpty_ver = lock["packages"]["conpty"]["version"]
    jb_ver = lock["fonts"]["jetbrains_mono"]["version"]
    dejavu_ver = lock["fonts"]["dejavu"]["version"]

    if spec.platform == "linux-x64":
        contents_block = "\n".join(
            [
                f"- `panterm/panterm` — Linux x86_64 executable (glibc >= {glibc_floor} floor, "
                "static C++ runtime with no `libstdc++` dependency)",
                "- `panterm/LICENSE` — Upstream terminal engine MIT licence",
                "- `panterm/LICENSE-PanCode.txt` — PanCode License 1.0 (PanCode patches and branding)",
                "- `panterm/LICENSE-JetBrainsMono.txt`, `panterm/LICENSE-NerdFonts.txt`, "
                "`panterm/NOTICE-NerdFonts-Components.txt`, `panterm/LICENSE-DejaVu.txt` — "
                "Embedded font licences and notices",
                "- `panterm/README.md` — This file",
            ]
        )
        runtime_block = (
            f"Requires Linux x86_64 with `glibc >= {glibc_floor}` (RHEL 8, Ubuntu 20.04, Debian 11, or newer), "
            "`libfreetype.so.6`, `libfontconfig.so.1`, and desktop graphics/windowing libraries loaded at runtime "
            "(Vulkan, Wayland or X11, and `libxkbcommon.so.0`; an X11 session also needs `libxkbcommon-x11.so.0` "
            "and `libxcb-xkb.so.1`)."
        )
    else:
        contents_block = "\n".join(
            [
                "- `panterm/panterm.exe` — Windows x86_64 executable (static MSVC CRT, no VC++ Redistributable required)",
                f"- `panterm/conpty.dll` and `panterm/x64/OpenConsole.exe` — Pinned Microsoft ConPTY {conpty_ver} "
                "runtime (keep beside `panterm.exe`)",
                "- `panterm/LICENSE` — Upstream terminal engine MIT licence",
                "- `panterm/LICENSE-PanCode.txt` — PanCode License 1.0 (PanCode patches and branding)",
                "- `panterm/LICENSE-ConPTY.txt` — Microsoft ConPTY MIT licence",
                "- `panterm/LICENSE-JetBrainsMono.txt`, `panterm/LICENSE-NerdFonts.txt`, "
                "`panterm/NOTICE-NerdFonts-Components.txt`, `panterm/LICENSE-DejaVu.txt` — "
                "Embedded font licences and notices",
                "- `panterm/README.md` — This file",
            ]
        )
        runtime_block = (
            "Requires Windows 10/11 x86_64. Keep `conpty.dll` and `x64/OpenConsole.exe` in the same directory "
            "layout beside `panterm.exe`."
        )

    text = f"""# PanTerm {version} ({spec.platform})

PanTerm is PanCode's single-purpose desktop terminal window, built from pinned upstream
sources (`{upstream_tag}`, commit `{upstream_sha}`) with PanCode's `apps/panterm/patches/`
queue and embedded fonts (JetBrainsMono Nerd Font Mono `{jb_ver}` and DejaVu `{dejavu_ver}`).

## Contents

{contents_block}

## Runtime requirements

{runtime_block}

## Usage

PanTerm is provisioned and launched by PanCode with `--config-dir <dir>` pointing to a
PanCode-generated `config.toml` that sets `[shell].program`. Standalone invocation without
`[shell].program` (or `-e`) exits non-zero by design.

Source, lockfile, and build instructions: `https://github.com/panmorphic/pancode` (`apps/panterm/`).
"""
    return text.encode("utf-8")


def validate_member_name(name: str) -> None:
    stripped = name.rstrip("/")
    if not stripped or name.startswith("/") or name.startswith("\\") or ".." in Path(stripped).parts:
        die(f"unsafe archive member path: {name!r}")
    if "rio" in name.lower():
        die(f"archive member name contains forbidden 'rio': {name!r}")
    if stripped.lower().endswith(".pdb"):
        die(f"archive member must not include debug symbols (.pdb): {name!r}")


def write_tar_gz(
    tmp_path: Path,
    directories: list[str],
    members: dict[str, tuple[int, Path | bytes]],
    mtime: int,
) -> None:
    with tmp_path.open("wb") as raw_out:
        with gzip.GzipFile(
            filename="",
            mode="wb",
            fileobj=raw_out,
            compresslevel=9,
            mtime=0,
        ) as gz_out:
            with tarfile.open(
                fileobj=gz_out,
                mode="w",
                format=tarfile.USTAR_FORMAT,
            ) as tf:
                all_entries: list[tuple[str, bool]] = [
                    *[(d, True) for d in directories],
                    *[(name, False) for name in members],
                ]
                all_entries.sort(key=lambda item: item[0])

                for rel, is_dir in all_entries:
                    info = tarfile.TarInfo(name=rel)
                    info.mtime = mtime
                    info.uid = 0
                    info.gid = 0
                    info.uname = ""
                    info.gname = ""
                    if is_dir:
                        info.type = tarfile.DIRTYPE
                        info.mode = 0o755
                        info.size = 0
                        tf.addfile(info)
                    else:
                        mode, src = members[rel]
                        info.type = tarfile.REGTYPE
                        info.mode = mode
                        if isinstance(src, Path):
                            info.size = src.stat().st_size
                            with src.open("rb") as f:
                                tf.addfile(info, f)
                        else:
                            info.size = len(src)
                            tf.addfile(info, io.BytesIO(src))


def write_zip(
    tmp_path: Path,
    directories: list[str],
    members: dict[str, tuple[int, Path | bytes]],
    dt_tuple: tuple[int, int, int, int, int, int],
) -> None:
    all_entries: list[tuple[str, bool]] = [
        *[(f"{d}/", True) for d in directories],
        *[(name, False) for name in members],
    ]
    all_entries.sort(key=lambda item: item[0])

    with zipfile.ZipFile(
        tmp_path,
        mode="w",
        compression=zipfile.ZIP_DEFLATED,
        compresslevel=9,
        allowZip64=False,
    ) as zf:
        for rel, is_dir in all_entries:
            zi = zipfile.ZipInfo(filename=rel, date_time=dt_tuple)
            zi.create_system = 3  # Unix
            if is_dir:
                zi.compress_type = zipfile.ZIP_STORED
                zi.external_attr = ((0o040755 & 0xFFFF) << 16) | 0x10
                zf.writestr(zi, b"")
            else:
                mode, src = members[rel]
                zi.compress_type = zipfile.ZIP_DEFLATED
                zi.external_attr = ((0o100000 | mode) & 0xFFFF) << 16
                data = src.read_bytes() if isinstance(src, Path) else src
                zf.writestr(zi, data, compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)


def verify_tar_gz(
    archive_path: Path,
    expected_dirs: list[str],
    expected_files: list[str],
    source_binary_hashes: dict[str, tuple[int, str]],
) -> tuple[list[str], dict[str, dict[str, object]]]:
    expected_entries = sorted([*expected_dirs, *expected_files])
    verified_entries: list[str] = []
    verified_binaries: dict[str, dict[str, object]] = {}

    with tarfile.open(archive_path, mode="r:gz") as tf:
        for tar_info in tf.getmembers():
            validate_member_name(tar_info.name)
            verified_entries.append(tar_info.name)
            if tar_info.isdir():
                if tar_info.name not in expected_dirs:
                    die(f"unexpected directory in archive: {tar_info.name}")
                continue
            if not tar_info.isreg():
                die(f"non-regular member in archive: {tar_info.name}")
            if tar_info.name in source_binary_hashes:
                extracted = tf.extractfile(tar_info)
                if extracted is None:
                    die(f"could not read binary member from archive: {tar_info.name}")
                h = hashlib.sha256()
                total = 0
                for chunk in iter(lambda: extracted.read(1 << 20), b""):
                    h.update(chunk)
                    total += len(chunk)
                actual_sha = h.hexdigest()
                expected_size, expected_sha = source_binary_hashes[tar_info.name]
                if total != expected_size or actual_sha != expected_sha:
                    die(
                        f"inner binary verification failed for {tar_info.name}: "
                        f"expected {expected_size}B/{expected_sha}, got {total}B/{actual_sha}"
                    )
                verified_binaries[tar_info.name] = {
                    "size": total,
                    "sha256": actual_sha,
                    "mode": oct(tar_info.mode),
                }

    if verified_entries != expected_entries:
        die(f"archive member list mismatch: expected {expected_entries}, got {verified_entries}")
    return verified_entries, verified_binaries


def verify_zip(
    archive_path: Path,
    expected_dirs: list[str],
    expected_files: list[str],
    source_binary_hashes: dict[str, tuple[int, str]],
) -> tuple[list[str], dict[str, dict[str, object]]]:
    expected_entries = sorted([*(f"{d}/" for d in expected_dirs), *expected_files])
    verified_entries: list[str] = []
    verified_binaries: dict[str, dict[str, object]] = {}

    with zipfile.ZipFile(archive_path, mode="r") as zf:
        bad = zf.testzip()
        if bad is not None:
            die(f"zip CRC check failed on member: {bad}")
        for zi in zf.infolist():
            validate_member_name(zi.filename)
            verified_entries.append(zi.filename)
            if zi.is_dir():
                if zi.filename.rstrip("/") not in expected_dirs:
                    die(f"unexpected directory in zip archive: {zi.filename}")
                continue
            if zi.filename in source_binary_hashes:
                with zf.open(zi, "r") as extracted:
                    h = hashlib.sha256()
                    total = 0
                    for chunk in iter(lambda: extracted.read(1 << 20), b""):
                        h.update(chunk)
                        total += len(chunk)
                actual_sha = h.hexdigest()
                expected_size, expected_sha = source_binary_hashes[zi.filename]
                if total != expected_size or actual_sha != expected_sha:
                    die(
                        f"inner binary verification failed for {zi.filename}: "
                        f"expected {expected_size}B/{expected_sha}, got {total}B/{actual_sha}"
                    )
                mode = (zi.external_attr >> 16) & 0o7777
                verified_binaries[zi.filename] = {
                    "size": total,
                    "sha256": actual_sha,
                    "mode": oct(mode),
                }

    if verified_entries != expected_entries:
        die(f"zip member list mismatch: expected {expected_entries}, got {verified_entries}")
    return verified_entries, verified_binaries


def pack_target(
    spec: TargetSpec,
    input_dir: Path,
    out_dir: Path,
    lock: dict,
    repo_root: Path,
    mtime: int,
) -> dict:
    dt_tuple = validate_mtime(mtime, spec.archive_format)

    if not input_dir.is_dir():
        die(f"input directory does not exist: {input_dir}")

    # Refuse unexpected files (such as .pdb or 'rio' leftovers) in the input directory.
    expected_input_paths = {rel for rel, _mode in spec.required_files}
    found_input_paths: set[str] = set()
    for root_str, _dirs, files in os.walk(input_dir):
        root_path = Path(root_str)
        for fn in files:
            full = root_path / fn
            if full.is_symlink() or not full.is_file():
                die(f"input entry must be a regular file (not symlink): {full}")
            rel = full.relative_to(input_dir).as_posix()
            validate_member_name(rel)
            found_input_paths.add(rel)

    missing = sorted(expected_input_paths - found_input_paths)
    if missing:
        die(f"input directory {input_dir} missing required file(s): {', '.join(missing)}")
    extra = sorted(found_input_paths - expected_input_paths)
    if extra:
        die(f"input directory {input_dir} contains unexpected file(s): {', '.join(extra)}")

    # Verify pinned member hashes from upstream.lock before packing.
    jb_lic_expected = lock["fonts"]["jetbrains_mono"]["license_sha256"]
    jb_lic_actual = sha256_file(input_dir / "LICENSE-JetBrainsMono.txt")
    if jb_lic_actual != jb_lic_expected:
        die(
            f"LICENSE-JetBrainsMono.txt sha256 mismatch: expected {jb_lic_expected}, got {jb_lic_actual}"
        )

    if spec.platform == "win-x64":
        conpty_expected = lock["packages"]["conpty"]["conpty_dll_sha256"]
        conpty_actual = sha256_file(input_dir / "conpty.dll")
        if conpty_actual != conpty_expected:
            die(f"conpty.dll sha256 mismatch: expected {conpty_expected}, got {conpty_actual}")
        oc_expected = lock["packages"]["conpty"]["openconsole_x64_sha256"]
        oc_actual = sha256_file(input_dir / "x64/OpenConsole.exe")
        if oc_actual != oc_expected:
            die(f"x64/OpenConsole.exe sha256 mismatch: expected {oc_expected}, got {oc_actual}")

    pancode_license = repo_root / "LICENSE"
    if not pancode_license.is_file():
        die(f"repository LICENSE missing: {pancode_license}")
    pancode_license_bytes = pancode_license.read_bytes()
    readme_bytes = render_archive_readme(lock, spec)

    # Assemble member map under `panterm/`: member_path -> (mode, source_path | bytes)
    directories = [TOP_PREFIX, *(f"{TOP_PREFIX}/{d}" for d in spec.subdirs)]
    members: dict[str, tuple[int, Path | bytes]] = {}
    for rel, mode in spec.required_files:
        members[f"{TOP_PREFIX}/{rel}"] = (mode, input_dir / rel)
    members[f"{TOP_PREFIX}/LICENSE-PanCode.txt"] = (0o644, pancode_license_bytes)
    members[f"{TOP_PREFIX}/README.md"] = (0o644, readme_bytes)

    for rel in [*directories, *members.keys()]:
        validate_member_name(rel)

    source_binary_hashes: dict[str, tuple[int, str]] = {}
    for rel in spec.binary_members:
        p = input_dir / rel
        size = p.stat().st_size
        if size == 0:
            die(f"binary file is empty: {p}")
        verify_binary_magic(p, spec.binary_magic)
        source_binary_hashes[f"{TOP_PREFIX}/{rel}"] = (size, sha256_file(p))

    version = lock["panterm"]["version"]
    archive_name = f"panterm-{version}-{spec.platform}.{spec.archive_format}"
    out_dir.mkdir(parents=True, exist_ok=True)
    archive_path = out_dir / archive_name
    tmp_path = out_dir / f".{archive_name}.part.{os.getpid()}"
    expected_files = sorted(members.keys())

    try:
        if spec.archive_format == "tar.gz":
            write_tar_gz(tmp_path, directories, members, mtime)
            verified_entries, verified_binaries = verify_tar_gz(
                tmp_path, directories, expected_files, source_binary_hashes
            )
        elif spec.archive_format == "zip":
            assert dt_tuple is not None
            write_zip(tmp_path, directories, members, dt_tuple)
            verified_entries, verified_binaries = verify_zip(
                tmp_path, directories, expected_files, source_binary_hashes
            )
        else:
            die(f"unsupported archive format: {spec.archive_format}")

        if set(verified_binaries.keys()) != set(source_binary_hashes.keys()):
            die("archive verification missed one or more binary members")

        archive_sha = sha256_file(tmp_path)
        archive_size = tmp_path.stat().st_size
        os.replace(tmp_path, archive_path)
    finally:
        if tmp_path.exists():
            tmp_path.unlink()

    # Write per-archive .sha256 sidecar only after the verified archive is published.
    sidecar_path = out_dir / f"{archive_name}.sha256"
    sidecar_tmp = out_dir / f".{archive_name}.sha256.part.{os.getpid()}"
    try:
        sidecar_tmp.write_text(f"{archive_sha}  {archive_name}\n", encoding="utf-8")
        os.replace(sidecar_tmp, sidecar_path)
    finally:
        if sidecar_tmp.exists():
            sidecar_tmp.unlink()

    return {
        "version": version,
        "target": spec.triple,
        "platform": spec.platform,
        "archive": archive_name,
        "archive_path": str(archive_path),
        "archive_size": archive_size,
        "archive_sha256": archive_sha,
        "sidecar_path": str(sidecar_path),
        "members": verified_entries,
        "binaries": verified_binaries,
    }


def write_verified_sums(out_dir: Path, results: list[dict]) -> Path:
    if not results:
        die("no verified archives to write into SHA256SUMS")
    ordered = sorted(results, key=lambda r: str(r["archive"]))
    lines = [f"{r['archive_sha256']}  {r['archive']}\n" for r in ordered]
    sums_path = out_dir / "SHA256SUMS"
    tmp_path = out_dir / f".SHA256SUMS.part.{os.getpid()}"
    try:
        tmp_path.write_text("".join(lines), encoding="utf-8")
        os.replace(tmp_path, sums_path)
    finally:
        if tmp_path.exists():
            tmp_path.unlink()
    return sums_path


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Pack PanTerm build output directories into deterministic release archives."
    )
    parser.add_argument(
        "--target",
        action="append",
        required=True,
        help="Target platform (linux-x64, win-x64, x86_64-unknown-linux-gnu, or x86_64-pc-windows-msvc); repeatable with matching --input-dir",
    )
    parser.add_argument(
        "--input-dir",
        action="append",
        required=True,
        help="Build output directory containing the built PanTerm binary and licence files; repeatable in order matching --target",
    )
    parser.add_argument(
        "--out-dir",
        required=True,
        help="Output directory outside the repository checkout where archives are written",
    )
    parser.add_argument(
        "--mtime",
        type=int,
        default=DEFAULT_MTIME,
        help=f"Normalized archive member mtime in Unix seconds (default: {DEFAULT_MTIME})",
    )
    parser.add_argument(
        "--write-sums",
        action="store_true",
        help="Also write a separate SHA256SUMS listing ONLY the archives verified in this run",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        help="Print verification metadata as JSON",
    )
    args = parser.parse_args()

    if len(args.target) != len(args.input_dir):
        die(
            f"mismatched --target ({len(args.target)}) and --input-dir ({len(args.input_dir)}) counts"
        )

    jobs: list[tuple[TargetSpec, Path]] = []
    seen_platforms: set[str] = set()
    for raw_target, raw_input in zip(args.target, args.input_dir):
        platform_key = TARGET_ALIASES.get(raw_target)
        if platform_key is None:
            die(
                f"unsupported target {raw_target!r}; supported: {', '.join(sorted(TARGET_ALIASES))}"
            )
        if platform_key in seen_platforms:
            die(f"duplicate target platform in one invocation: {platform_key}")
        seen_platforms.add(platform_key)
        spec = TARGET_SPECS[platform_key]
        validate_mtime(args.mtime, spec.archive_format)
        jobs.append((spec, Path(raw_input)))

    script_dir = Path(__file__).resolve().parent
    panterm_dir = script_dir.parent
    repo_root = panterm_dir.parent.parent
    lock_path = panterm_dir / "upstream.lock"
    if not lock_path.is_file():
        die(f"missing lock file: {lock_path}")

    with lock_path.open("rb") as f:
        lock = tomllib.load(f)

    out_dir = Path(args.out_dir)
    assert_outside_repo(out_dir, repo_root, "--out-dir")

    results: list[dict] = []
    for spec, input_dir in jobs:
        results.append(
            pack_target(
                spec=spec,
                input_dir=input_dir,
                out_dir=out_dir,
                lock=lock,
                repo_root=repo_root,
                mtime=args.mtime,
            )
        )

    sums_path: Path | None = None
    if args.write_sums:
        sums_path = write_verified_sums(out_dir, results)

    if args.json:
        if len(results) == 1:
            payload = dict(results[0])
            if sums_path is not None:
                payload["sha256sums_path"] = str(sums_path)
            print(json.dumps(payload, indent=2, sort_keys=True))
        else:
            payload = {"archives": results}
            if sums_path is not None:
                payload["sha256sums_path"] = str(sums_path)
            print(json.dumps(payload, indent=2, sort_keys=True))
    else:
        for result in results:
            print(f"archive: {result['archive_path']}")
            print(f"  size:    {result['archive_size']} B")
            print(f"  sha256:  {result['archive_sha256']}")
            print(f"  sidecar: {result['sidecar_path']}")
            for name, meta in result["binaries"].items():
                print(
                    f"  inner:   {name} ({meta['size']} B, {meta['mode']}) sha256={meta['sha256']}"
                )
            print(f"  files:   {', '.join(result['members'])}")
        if sums_path is not None:
            print(f"sums:    {sums_path}")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
