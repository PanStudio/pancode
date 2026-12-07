#!/usr/bin/env python3
# SPDX-License-Identifier: LicenseRef-PanCode-1.0
# SPDX-FileCopyrightText: 2026 Anthony Kougkas
"""Pack a signed PanTerm.app bundle into a deterministic USTAR .tar.gz archive.

Normalizes member ordering, mtime (SOURCE_DATE_EPOCH or fixed default), uid/gid
(0/0), uname/gname (empty), file modes (0755 dirs/executables, 0644 files),
symlink entries (preserved as symlinks without dereferencing), and gzip header
(mtime=0, empty filename), with zero PAX headers, xattrs, or macOS AppleDouble
metadata. Re-reads the written archive to verify layout, metadata invariants,
and byte-for-byte SHA-256 of PanTerm.app/Contents/MacOS/panterm.

Usage:
  pack-app.py --app PATH/PanTerm.app --output PATH/panterm-<ver>-darwin-<arch>.tar.gz [--mtime UNIX_SEC]
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import os
import posixpath
import stat
import struct
import sys
import tarfile
from pathlib import Path

# Fixed default archive mtime (2026-01-01T00:00:00Z), matching apps/panterm/scripts/pack-archive.py.
DEFAULT_MTIME = 1767225600
REQUIRED_MEMBERS = frozenset(
    {
        "PanTerm.app/Contents/Info.plist",
        "PanTerm.app/Contents/PkgInfo",
        "PanTerm.app/Contents/MacOS/panterm",
        "PanTerm.app/Contents/Resources/panterm.icns",
        "PanTerm.app/Contents/_CodeSignature/CodeResources",
    }
)


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _resolve_mtime(explicit: int | None) -> int:
    if explicit is not None:
        if explicit < 0:
            raise ValueError(f"--mtime must be non-negative, got {explicit}")
        return explicit
    raw_env = os.environ.get("SOURCE_DATE_EPOCH", "").strip()
    if raw_env:
        try:
            val = int(raw_env, 10)
        except ValueError as err:
            raise ValueError(f"invalid SOURCE_DATE_EPOCH={raw_env!r}: {err}") from err
        if val < 0:
            raise ValueError(f"SOURCE_DATE_EPOCH must be non-negative, got {val}")
        return val
    return DEFAULT_MTIME


def _validate_symlinks(symlinks: dict[str, str], max_hops: int = 40) -> None:
    """Validate every symlink resolves strictly inside PanTerm.app/ even through chained symlinks."""
    for arcname, linkname in symlinks.items():
        if not linkname or "\x00" in linkname:
            raise ValueError(f"empty or NUL symlink target on {arcname}")
        if linkname.startswith("/") or linkname.startswith("\\") or "\\" in linkname:
            raise ValueError(f"absolute or backslash symlink target refused on {arcname}: {linkname!r}")
        parts = posixpath.dirname(arcname).split("/")
        queue = [seg for seg in linkname.split("/") if seg and seg != "."]
        hops = 0
        while queue:
            seg = queue.pop(0)
            if seg == "..":
                if len(parts) <= 1:
                    raise ValueError(f"escaping symlink target refused on {arcname}: {linkname!r}")
                parts.pop()
                continue
            parts.append(seg)
            cur = "/".join(parts)
            if cur in symlinks:
                hops += 1
                if hops > max_hops:
                    raise ValueError(f"symlink loop detected from {arcname}: {linkname!r}")
                target = symlinks[cur]
                if not target or "\x00" in target or target.startswith("/") or target.startswith("\\") or "\\" in target:
                    raise ValueError(f"unsafe chained symlink target on {cur}: {target!r}")
                parts.pop()
                queue = [s for s in target.split("/") if s and s != "."] + queue
        resolved = "/".join(parts)
        if not resolved.startswith("PanTerm.app/"):
            raise ValueError(
                f"symlink target must stay strictly inside PanTerm.app/: {arcname} -> {linkname!r} (resolved {resolved!r})"
            )


def _collect_entries(app_dir: Path) -> list[tuple[str, Path]]:
    """Return sorted (archive_name, host_path) pairs starting with PanTerm.app."""
    if app_dir.name != "PanTerm.app":
        raise ValueError(f"--app directory must be named PanTerm.app, got {app_dir}")
    if not app_dir.is_dir() or app_dir.is_symlink():
        raise ValueError(f"--app must be a real directory: {app_dir}")

    entries: list[tuple[str, Path]] = [("PanTerm.app", app_dir)]

    def walk(cur: Path, rel_prefix: str) -> None:
        names = sorted(os.listdir(cur))
        for name in names:
            if name.startswith("._") or name == ".DS_Store":
                raise ValueError(f"macOS metadata junk found inside bundle: {rel_prefix}/{name}")
            child = cur / name
            arcname = f"{rel_prefix}/{name}"
            st = os.lstat(child)
            mode = st.st_mode
            if stat.S_ISLNK(mode):
                entries.append((arcname, child))
            elif stat.S_ISDIR(mode):
                entries.append((arcname, child))
                walk(child, arcname)
            elif stat.S_ISREG(mode):
                entries.append((arcname, child))
            else:
                raise ValueError(f"unsupported special file inside bundle: {arcname} (mode={oct(mode)})")

    walk(app_dir, "PanTerm.app")
    return entries


def pack_app(app_dir: Path, output_path: Path, mtime: int) -> None:
    entries = _collect_entries(app_dir)
    symlinks: dict[str, str] = {}
    for arcname, host_path in entries:
        st = os.lstat(host_path)
        if stat.S_ISLNK(st.st_mode):
            symlinks[arcname] = os.readlink(host_path)
    _validate_symlinks(symlinks)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = output_path.parent / f".{output_path.name}.tmp.{os.getpid()}"
    try:
        with tmp_path.open("wb") as raw:
            with gzip.GzipFile(filename="", mode="wb", fileobj=raw, compresslevel=9, mtime=0) as gz:
                with tarfile.open(fileobj=gz, mode="w", format=tarfile.USTAR_FORMAT) as tf:
                    for arcname, host_path in entries:
                        st = os.lstat(host_path)
                        ti = tarfile.TarInfo(name=arcname)
                        ti.uid = 0
                        ti.gid = 0
                        ti.uname = ""
                        ti.gname = ""
                        ti.mtime = mtime
                        if stat.S_ISLNK(st.st_mode):
                            ti.type = tarfile.SYMTYPE
                            ti.linkname = symlinks[arcname]
                            ti.mode = 0o777
                            ti.size = 0
                            tf.addfile(ti)
                        elif stat.S_ISDIR(st.st_mode):
                            ti.type = tarfile.DIRTYPE
                            ti.mode = 0o755
                            ti.size = 0
                            tf.addfile(ti)
                        else:
                            ti.type = tarfile.REGTYPE
                            ti.mode = 0o755 if (st.st_mode & 0o111) != 0 else 0o644
                            ti.size = st.st_size
                            with host_path.open("rb") as src:
                                tf.addfile(ti, fileobj=src)

        size, count, digest = verify_archive(tmp_path, app_dir, mtime)
        os.replace(tmp_path, output_path)
        print(f"packed {output_path} ({size} bytes, {count} USTAR entries, mtime={mtime}, sha256={digest})")
    finally:
        if tmp_path.exists():
            tmp_path.unlink()


def verify_archive(archive_path: Path, source_app: Path, expected_mtime: int) -> tuple[int, int, str]:
    # Verify gzip header: magic 1f 8b, method 8, no FNAME (0x08), mtime == 0.
    with archive_path.open("rb") as f:
        hdr = f.read(10)
    if len(hdr) < 10 or hdr[0:2] != b"\x1f\x8b" or hdr[2] != 8:
        raise ValueError(f"{archive_path}: invalid gzip header")
    flags = hdr[3]
    gz_mtime = struct.unpack_from("<I", hdr, 4)[0]
    if flags & 0x08:
        raise ValueError(f"{archive_path}: gzip header unexpectedly carries FNAME")
    if gz_mtime != 0:
        raise ValueError(f"{archive_path}: gzip header mtime={gz_mtime}, expected 0")

    with tarfile.open(archive_path, "r:gz") as tf:
        members = tf.getmembers()
        if not members:
            raise ValueError(f"{archive_path}: archive is empty")

        names = [m.name for m in members]
        by_name: dict[str, tarfile.TarInfo] = {}
        archive_symlinks: dict[str, str] = {}
        for m in members:
            if not (m.name == "PanTerm.app" or m.name.startswith("PanTerm.app/")):
                raise ValueError(f"{archive_path}: entry outside PanTerm.app/: {m.name}")
            if "/._" in m.name or m.name.startswith("._") or m.name.endswith(".DS_Store"):
                raise ValueError(f"{archive_path}: contains macOS metadata junk: {m.name}")
            if m.uid != 0 or m.gid != 0 or m.uname != "" or m.gname != "":
                raise ValueError(
                    f"{archive_path}: unnormalized owner on {m.name}: "
                    f"uid={m.uid} gid={m.gid} uname={m.uname!r} gname={m.gname!r}"
                )
            if m.mtime != expected_mtime:
                raise ValueError(f"{archive_path}: mtime mismatch on {m.name}: {m.mtime} != {expected_mtime}")
            if m.pax_headers:
                raise ValueError(f"{archive_path}: unexpected PAX headers on {m.name}: {m.pax_headers}")
            if m.islnk():
                raise ValueError(f"{archive_path}: unexpected hard link in archive: {m.name} -> {m.linkname!r}")
            if m.issym():
                archive_symlinks[m.name] = m.linkname
            if m.isdir() and m.mode != 0o755:
                raise ValueError(f"{archive_path}: unexpected dir mode {oct(m.mode)} on {m.name}")
            if m.isfile() and m.mode not in (0o644, 0o755):
                raise ValueError(f"{archive_path}: unexpected file mode {oct(m.mode)} on {m.name}")
            by_name[m.name] = m

        _validate_symlinks(archive_symlinks)

        missing = sorted(REQUIRED_MEMBERS - set(names))
        if missing:
            raise ValueError(f"{archive_path}: missing required bundle member(s): {missing}")

        exe = by_name["PanTerm.app/Contents/MacOS/panterm"]
        if not exe.isfile() or exe.mode != 0o755:
            raise ValueError(f"{archive_path}: PanTerm.app/Contents/MacOS/panterm must be regular mode 0755")
        extracted = tf.extractfile(exe)
        if extracted is None:
            raise ValueError(f"{archive_path}: could not read PanTerm.app/Contents/MacOS/panterm")
        actual_bin_sha = _sha256_bytes(extracted.read())
        expected_bin_sha = _sha256_file(source_app / "Contents" / "MacOS" / "panterm")
        if actual_bin_sha != expected_bin_sha:
            raise ValueError(
                f"{archive_path}: inner panterm SHA-256 mismatch: {actual_bin_sha} != {expected_bin_sha}"
            )

    return archive_path.stat().st_size, len(names), _sha256_file(archive_path)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--app", type=Path, required=True, help="Path to signed PanTerm.app directory")
    parser.add_argument("--output", type=Path, required=True, help="Destination .tar.gz path")
    parser.add_argument("--mtime", type=int, default=None, help="Unix timestamp for archive entries")
    args = parser.parse_args()

    mtime = _resolve_mtime(args.mtime)
    pack_app(args.app, args.output, mtime)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
