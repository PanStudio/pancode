#!/usr/bin/env bash
# SPDX-License-Identifier: LicenseRef-PanCode-1.0
# SPDX-FileCopyrightText: 2026 Anthony Kougkas
# Build PanTerm.app archives for macOS on a macOS host (GitHub Actions macOS runner)
# from the exact upstream pin, Rust release manifest, embedded fonts, and patch queue
# declared in apps/panterm/upstream.lock and apps/panterm/patches/.
#
# All clones, toolchains, caches, and intermediate build artifacts stay inside
# --work-dir; verified PanTerm.app archives land in --out-dir:
#   panterm-<version>-darwin-arm64.tar.gz   (members: PanTerm.app/...)
#   panterm-<version>-darwin-x64.tar.gz     (members: PanTerm.app/...)
#
# Written to be compatible with macOS's default /bin/bash 3.2 and BSD userland.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
PANTERM_DIR="$(cd "$SCRIPT_DIR/.." && pwd -P)"
REPO_ROOT="$(cd "$PANTERM_DIR/../.." && pwd -P)"
LOCK_FILE="$PANTERM_DIR/upstream.lock"

TARGET="all"
WORK_DIR=""
OUT_DIR=""

usage() {
	cat <<'EOF'
Usage: apps/panterm/macos/build.sh [--target <triple|all>] --work-dir <dir> --out-dir <dir>

Build signed macOS PanTerm.app archives from apps/panterm/upstream.lock and apps/panterm/patches/.

Supported targets:
  all                        Build both aarch64-apple-darwin and x86_64-apple-darwin (default)
  aarch64-apple-darwin       Build Apple Silicon archive (panterm-<ver>-darwin-arm64.tar.gz)
  x86_64-apple-darwin        Build Intel x64 archive (panterm-<ver>-darwin-x64.tar.gz)

Required arguments:
  --work-dir <dir>           Isolated work directory outside the repository
                             (holds TMPDIR, CARGO_HOME, RUSTUP_HOME, XDG_CACHE_HOME,
                              downloads, patched source, and target/)
  --out-dir <dir>            Output directory outside the repository for the .tar.gz archive(s)

Options:
  --target <triple|all>      Target triple or 'all' (default: all)
  -h, --help                 Show this help message
EOF
}

die() {
	printf 'panterm macos build: error: %s\n' "$*" >&2
	exit 1
}

log() {
	printf 'panterm macos build: %s\n' "$*"
}

while [[ $# -gt 0 ]]; do
	case "$1" in
		--target)
			[[ $# -ge 2 ]] || die "--target requires a value"
			TARGET="$2"
			shift 2
			;;
		--work-dir)
			[[ $# -ge 2 ]] || die "--work-dir requires a value"
			WORK_DIR="$2"
			shift 2
			;;
		--out-dir)
			[[ $# -ge 2 ]] || die "--out-dir requires a value"
			OUT_DIR="$2"
			shift 2
			;;
		-h|--help)
			usage
			exit 0
			;;
		*)
			die "unknown argument: $1 (see --help)"
			;;
	esac
done

[[ -n "$WORK_DIR" ]] || die "missing required --work-dir"
[[ -n "$OUT_DIR" ]] || die "missing required --out-dir"
[[ -f "$LOCK_FILE" ]] || die "missing lock file: $LOCK_FILE"

BUILD_TARGETS=()
case "$TARGET" in
	all)
		BUILD_TARGETS=("aarch64-apple-darwin" "x86_64-apple-darwin")
		;;
	aarch64-apple-darwin|x86_64-apple-darwin)
		BUILD_TARGETS=("$TARGET")
		;;
	*)
		die "unsupported target '$TARGET'; supported targets are all, aarch64-apple-darwin, and x86_64-apple-darwin"
		;;
esac

HOST_OS="$(uname -s)"
HOST_ARCH="$(uname -m)"
if [[ "$HOST_OS" != "Darwin" ]]; then
	die "apps/panterm/macos/build.sh requires a macOS host (found $HOST_OS $HOST_ARCH)"
fi

case "$HOST_ARCH" in
	arm64)
		HOST_TRIPLE="aarch64-apple-darwin"
		;;
	x86_64)
		HOST_TRIPLE="x86_64-apple-darwin"
		;;
	*)
		die "unsupported macOS host architecture: $HOST_ARCH"
		;;
esac

for cmd in git curl tar shasum codesign plutil lipo otool; do
	command -v "$cmd" >/dev/null 2>&1 || die "required macOS host tool not found on PATH: $cmd"
done

# Locate Python 3.11+ (needed for stdlib tomllib). Xcode's /usr/bin/python3 may be 3.9.
PYTHON=""
for candidate in \
	"${PANTERM_PYTHON:-}" \
	"$(command -v python3 2>/dev/null || true)" \
	"$(command -v python3.13 2>/dev/null || true)" \
	"$(command -v python3.12 2>/dev/null || true)" \
	"$(command -v python3.11 2>/dev/null || true)" \
	"/opt/homebrew/bin/python3" \
	"/usr/local/bin/python3"; do
	[[ -n "$candidate" && -x "$candidate" ]] || continue
	if "$candidate" -S -c 'import sys, tomllib; assert sys.version_info >= (3, 11)' >/dev/null 2>&1; then
		PYTHON="$candidate"
		break
	fi
done
[[ -n "$PYTHON" ]] || die "Python 3.11+ with stdlib tomllib not found (set PANTERM_PYTHON or install Python 3.11+)"
log "using Python: $PYTHON ($("$PYTHON" --version 2>&1))"

# Canonicalize paths BEFORE mkdir so rejected paths never create directories.
resolve_path_strict() {
	"$PYTHON" -S - "$1" <<'PY'
import os, sys
print(os.path.realpath(os.path.abspath(sys.argv[1])))
PY
}

WORK_DIR="$(resolve_path_strict "$WORK_DIR")"
OUT_DIR="$(resolve_path_strict "$OUT_DIR")"

validate_isolated_paths() {
	local work="$1"
	local out="$2"

	[[ "$work" != "/" ]] || die "--work-dir must not be /"
	[[ "$out" != "/" ]] || die "--out-dir must not be /"

	case "$work" in
		"$REPO_ROOT"|"$REPO_ROOT"/*)
			die "--work-dir must be outside the repository ($REPO_ROOT): $work"
			;;
	esac
	case "$out" in
		"$REPO_ROOT"|"$REPO_ROOT"/*)
			die "--out-dir must be outside the repository ($REPO_ROOT): $out"
			;;
	esac
	case "$REPO_ROOT" in
		"$work"|"$work"/*)
			die "repository checkout ($REPO_ROOT) must not be inside --work-dir ($work)"
			;;
		"$out"|"$out"/*)
			die "repository checkout ($REPO_ROOT) must not be inside --out-dir ($out)"
			;;
	esac
	case "$SCRIPT_DIR" in
		"$work"|"$work"/*)
			die "script directory ($SCRIPT_DIR) must not be inside --work-dir ($work)"
			;;
		"$out"|"$out"/*)
			die "script directory ($SCRIPT_DIR) must not be inside --out-dir ($out)"
			;;
	esac
}

validate_isolated_paths "$WORK_DIR" "$OUT_DIR"

mkdir -p "$WORK_DIR" "$OUT_DIR"
WORK_DIR="$(cd "$WORK_DIR" && pwd -P)"
OUT_DIR="$(cd "$OUT_DIR" && pwd -P)"
validate_isolated_paths "$WORK_DIR" "$OUT_DIR"

# Parse upstream.lock into shell variables with zero hardcoded pins.
eval "$("$PYTHON" -S - "$LOCK_FILE" <<'PY'
import shlex, sys, tomllib

with open(sys.argv[1], "rb") as f:
    lock = tomllib.load(f)

pairs = {
    "PANTERM_VERSION": lock["panterm"]["version"],
    "PANTERM_PRODUCT_NAME": lock["panterm"]["product_name"],
    "PANTERM_WINDOW_TITLE": lock["panterm"]["window_title"],
    "PANTERM_COMPANY_NAME": lock["panterm"]["company_name"],
    "PANTERM_APP_ID": lock["panterm"]["app_id"],
    "UPSTREAM_REPO": lock["upstream"]["repo"],
    "UPSTREAM_TAG": lock["upstream"]["tag"],
    "UPSTREAM_SHA": lock["upstream"]["sha"],
    "RUST_DIST_SERVER": lock["tools"]["rust"]["dist_server"],
    "RUST_DIST_MANIFEST_SHA256": lock["tools"]["rust"]["dist_manifest_sha256"],
    "JB_URL": lock["fonts"]["jetbrains_mono"]["url"],
    "JB_SHA256": lock["fonts"]["jetbrains_mono"]["sha256"],
    "JB_REGULAR_MEMBER": lock["fonts"]["jetbrains_mono"]["regular_member"],
    "JB_REGULAR_SHA256": lock["fonts"]["jetbrains_mono"]["regular_sha256"],
    "JB_BOLD_MEMBER": lock["fonts"]["jetbrains_mono"]["bold_member"],
    "JB_BOLD_SHA256": lock["fonts"]["jetbrains_mono"]["bold_sha256"],
    "JB_ITALIC_MEMBER": lock["fonts"]["jetbrains_mono"]["italic_member"],
    "JB_ITALIC_SHA256": lock["fonts"]["jetbrains_mono"]["italic_sha256"],
    "JB_BOLD_ITALIC_MEMBER": lock["fonts"]["jetbrains_mono"]["bold_italic_member"],
    "JB_BOLD_ITALIC_SHA256": lock["fonts"]["jetbrains_mono"]["bold_italic_sha256"],
    "JB_LICENSE_MEMBER": lock["fonts"]["jetbrains_mono"]["license_member"],
    "JB_LICENSE_SHA256": lock["fonts"]["jetbrains_mono"]["license_sha256"],
    "DEJAVU_URL": lock["fonts"]["dejavu"]["url"],
    "DEJAVU_SHA256": lock["fonts"]["dejavu"]["sha256"],
    "DEJAVU_MONO_MEMBER": lock["fonts"]["dejavu"]["mono_member"],
    "DEJAVU_MONO_SHA256": lock["fonts"]["dejavu"]["mono_sha256"],
    "DEJAVU_SANS_MEMBER": lock["fonts"]["dejavu"]["sans_member"],
    "DEJAVU_SANS_SHA256": lock["fonts"]["dejavu"]["sans_sha256"],
}
for k, v in pairs.items():
    print(f"{k}={shlex.quote(str(v))}")
PY
)"

# Isolate every cache, toolchain, temp dir, and cargo target directory inside WORK_DIR.
export TMPDIR="$WORK_DIR/tmp"
export CARGO_HOME="$WORK_DIR/cargo-home"
export XDG_CACHE_HOME="$WORK_DIR/xdg-cache"
export CARGO_TARGET_DIR="$WORK_DIR/target"
DL_DIR="$WORK_DIR/dl"
TOOLS_DIR="$WORK_DIR/tools"
SRC_DIR="$WORK_DIR/src"

mkdir -p "$TMPDIR" "$CARGO_HOME" "$XDG_CACHE_HOME" "$CARGO_TARGET_DIR" "$DL_DIR" "$TOOLS_DIR"

# Unset git-hook / worktree env vars so cloning upstream operates cleanly.
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_PREFIX
# Never set global RUSTFLAGS: upstream's .cargo/config.toml sets target-specific flags
# (including -Ctarget-cpu=apple-m1 for aarch64-apple-darwin).
unset RUSTFLAGS

sha256_of() {
	shasum -a 256 "$1" | awk '{print $1}'
}

verify_sha256() {
	local file="$1"
	local expected="$2"
	local actual
	actual="$(sha256_of "$file")"
	if [[ "$actual" != "$expected" ]]; then
		die "sha256 mismatch for $file: expected $expected, got $actual"
	fi
}

fetch_verified() {
	local url="$1"
	local dest="$2"
	local expected="$3"
	if [[ -f "$dest" ]]; then
		verify_sha256 "$dest" "$expected"
		return 0
	fi
	log "fetching $(basename "$dest")"
	local part="${dest}.part.$$"
	rm -f "$part"
	curl --fail --location --silent --show-error --retry 3 --retry-delay 2 --output "$part" "$url"
	verify_sha256 "$part" "$expected"
	mv -f "$part" "$dest"
}

extract_tar_member() {
	local archive="$1"
	local member="$2"
	local dest="$3"
	local expected_sha="$4"
	"$PYTHON" -S - "$archive" "$member" "$dest" "$expected_sha" <<'PY'
import hashlib, os, sys, tarfile

archive, member, dest, expected = sys.argv[1:5]
with tarfile.open(archive, "r:*") as tf:
    info = tf.getmember(member)
    if not info.isfile():
        sys.exit(f"archive member is not a regular file: {member}")
    src = tf.extractfile(info)
    if src is None:
        sys.exit(f"could not read archive member: {member}")
    data = src.read()

actual = hashlib.sha256(data).hexdigest()
if actual != expected:
    sys.exit(f"sha256 mismatch for {member}: expected {expected}, got {actual}")

os.makedirs(os.path.dirname(dest), exist_ok=True)
with open(dest, "wb") as out:
    out.write(data)
PY
}

# Locate host rustup binary (read-only); all writes go to RUSTUP_HOME inside WORK_DIR.
RUSTUP_BIN=""
if command -v rustup >/dev/null 2>&1; then
	RUSTUP_BIN="$(command -v rustup)"
elif [[ -x "${HOME:-}/.cargo/bin/rustup" ]]; then
	RUSTUP_BIN="$HOME/.cargo/bin/rustup"
elif [[ -x "/opt/homebrew/bin/rustup" ]]; then
	RUSTUP_BIN="/opt/homebrew/bin/rustup"
else
	die "rustup not found on PATH, ~/.cargo/bin/rustup, or /opt/homebrew/bin/rustup"
fi

# 1. Verify committed brand icons match site/assets/brand/pancode-mark.png.
log "verifying brand icons against site/assets/brand/pancode-mark.png"
"$PYTHON" -S "$PANTERM_DIR/scripts/generate-icons.py" --check

# 2. Clone pinned upstream Rio and verify the exact full commit SHA.
log "cloning $UPSTREAM_REPO @ $UPSTREAM_TAG"
rm -rf "$SRC_DIR"
git clone -c advice.detachedHead=false --depth 1 --branch "$UPSTREAM_TAG" --quiet "$UPSTREAM_REPO" "$SRC_DIR"
ACTUAL_SHA="$(git -C "$SRC_DIR" rev-parse HEAD)"
if [[ "$ACTUAL_SHA" != "$UPSTREAM_SHA" ]]; then
	die "upstream SHA mismatch for tag $UPSTREAM_TAG: expected $UPSTREAM_SHA, got $ACTUAL_SHA"
fi
log "verified upstream commit $ACTUAL_SHA"

# 3. Apply the patch queue in lexical order.
PATCH_FILES=()
while IFS= read -r patch_path; do
	PATCH_FILES+=("$patch_path")
done < <(LC_ALL=C find "$PANTERM_DIR/patches" -maxdepth 1 -type f -name '*.patch' | sort)
[[ ${#PATCH_FILES[@]} -gt 0 ]] || die "no patches found under $PANTERM_DIR/patches"

for patch_file in "${PATCH_FILES[@]}"; do
	log "applying patch $(basename "$patch_file")"
	git -C "$SRC_DIR" apply --check "$patch_file" || die "patch failed check: $(basename "$patch_file")"
	git -C "$SRC_DIR" apply "$patch_file" || die "patch failed to apply: $(basename "$patch_file")"
done

# 4. Stage lock file, brand icon, and pinned embedded primary + fallback fonts into the patched source tree.
cp "$LOCK_FILE" "$SRC_DIR/panterm.lock"
cp "$PANTERM_DIR/brand/panterm.ico" "$SRC_DIR/frontends/rioterm/src/router/resources/images/panterm-logo.ico"

JB_ARCHIVE="$DL_DIR/JetBrainsMono-${JB_SHA256}.tar.xz"
DEJAVU_ARCHIVE="$DL_DIR/dejavu-fonts-ttf-${DEJAVU_SHA256}.tar.bz2"
fetch_verified "$JB_URL" "$JB_ARCHIVE" "$JB_SHA256"
fetch_verified "$DEJAVU_URL" "$DEJAVU_ARCHIVE" "$DEJAVU_SHA256"

FONT_STAGE="$SRC_DIR/sugarloaf/src/font/resources/PanTerm"
mkdir -p "$FONT_STAGE"
extract_tar_member "$JB_ARCHIVE" "$JB_REGULAR_MEMBER" "$FONT_STAGE/JetBrainsMonoNerdFontMono-Regular.ttf" "$JB_REGULAR_SHA256"
extract_tar_member "$JB_ARCHIVE" "$JB_BOLD_MEMBER" "$FONT_STAGE/JetBrainsMonoNerdFontMono-Bold.ttf" "$JB_BOLD_SHA256"
extract_tar_member "$JB_ARCHIVE" "$JB_ITALIC_MEMBER" "$FONT_STAGE/JetBrainsMonoNerdFontMono-Italic.ttf" "$JB_ITALIC_SHA256"
extract_tar_member "$JB_ARCHIVE" "$JB_BOLD_ITALIC_MEMBER" "$FONT_STAGE/JetBrainsMonoNerdFontMono-BoldItalic.ttf" "$JB_BOLD_ITALIC_SHA256"
JB_LICENSE_TMP="$TMPDIR/OFL.$$.txt"
extract_tar_member "$JB_ARCHIVE" "$JB_LICENSE_MEMBER" "$JB_LICENSE_TMP" "$JB_LICENSE_SHA256"
verify_sha256 "$PANTERM_DIR/brand/fonts/LICENSE-JetBrainsMono.txt" "$JB_LICENSE_SHA256"
rm -f "$JB_LICENSE_TMP"
extract_tar_member "$DEJAVU_ARCHIVE" "$DEJAVU_MONO_MEMBER" "$FONT_STAGE/DejaVuSansMono.ttf" "$DEJAVU_MONO_SHA256"
extract_tar_member "$DEJAVU_ARCHIVE" "$DEJAVU_SANS_MEMBER" "$FONT_STAGE/DejaVuSans.ttf" "$DEJAVU_SANS_SHA256"

# 5. Enforce zero gaps against PanCode's derived glyph repertoire.
log "checking embedded font coverage against PanCode glyph repertoire"
"$PYTHON" -S "$PANTERM_DIR/scripts/check-glyphs.py" \
	--repo "$REPO_ROOT" \
	--font "$FONT_STAGE/JetBrainsMonoNerdFontMono-Regular.ttf" \
	--font "$FONT_STAGE/DejaVuSansMono.ttf" \
	--font "$FONT_STAGE/DejaVuSans.ttf"

# 6. Install the exact Rust toolchain declared by upstream's rust-toolchain.toml
# from the SHA-256-pinned Rust dist manifest into a manifest-keyed RUSTUP_HOME.
RUST_CHANNEL="$("$PYTHON" -S - "$SRC_DIR/rust-toolchain.toml" <<'PY'
import sys, tomllib
with open(sys.argv[1], "rb") as f:
    print(tomllib.load(f)["toolchain"]["channel"])
PY
)"
[[ -n "$RUST_CHANNEL" ]] || die "could not read toolchain.channel from $SRC_DIR/rust-toolchain.toml"

RUST_MANIFEST_URL="${RUST_DIST_SERVER%/}/dist/channel-rust-${RUST_CHANNEL}.toml"
RUST_MANIFEST_FILE="$DL_DIR/channel-rust-${RUST_CHANNEL}-${RUST_DIST_MANIFEST_SHA256}.toml"
fetch_verified "$RUST_MANIFEST_URL" "$RUST_MANIFEST_FILE" "$RUST_DIST_MANIFEST_SHA256"

export RUSTUP_HOME="$TOOLS_DIR/rust-${RUST_CHANNEL}-${RUST_DIST_MANIFEST_SHA256}"
mkdir -p "$RUSTUP_HOME"
log "ensuring pinned Rust toolchain $RUST_CHANNEL (host $HOST_TRIPLE, manifest ${RUST_DIST_MANIFEST_SHA256:0:12}) in $RUSTUP_HOME"

NEED_HOST_TOOLCHAIN=0
if ! "$RUSTUP_BIN" toolchain list | awk '{print $1}' | grep -x "${RUST_CHANNEL}-${HOST_TRIPLE}" >/dev/null; then
	NEED_HOST_TOOLCHAIN=1
fi

NEED_TARGET_STDS=()
for triple in "${BUILD_TARGETS[@]}"; do
	if [[ "$triple" != "$HOST_TRIPLE" ]]; then
		if [[ "$NEED_HOST_TOOLCHAIN" -eq 1 ]] || ! "$RUSTUP_BIN" target list --installed --toolchain "$RUST_CHANNEL" | grep -x "$triple" >/dev/null; then
			NEED_TARGET_STDS+=("$triple")
		fi
	fi
done

if [[ "$NEED_HOST_TOOLCHAIN" -eq 1 || ${#NEED_TARGET_STDS[@]} -gt 0 ]]; then
	LOCAL_RUST_DIST="$TMPDIR/rust-dist.$$"
	rm -rf "$LOCAL_RUST_DIST"
	mkdir -p "$LOCAL_RUST_DIST/dist"
	ln -sf "$RUST_MANIFEST_FILE" "$LOCAL_RUST_DIST/dist/channel-rust-${RUST_CHANNEL}.toml"
	printf '%s  channel-rust-%s.toml\n' "$RUST_DIST_MANIFEST_SHA256" "$RUST_CHANNEL" \
		> "$LOCAL_RUST_DIST/dist/channel-rust-${RUST_CHANNEL}.toml.sha256"

	COMPONENTS_TSV="$LOCAL_RUST_DIST/components.tsv"
	"$PYTHON" -S - "$RUST_MANIFEST_FILE" "$RUST_DIST_SERVER" "$HOST_TRIPLE" "$NEED_HOST_TOOLCHAIN" ${NEED_TARGET_STDS[@]+"${NEED_TARGET_STDS[@]}"} <<'PY' > "$COMPONENTS_TSV"
import re, sys, tomllib
from urllib.parse import urlparse

manifest_path, dist_server, host, need_host = sys.argv[1:5]
extra_targets = sys.argv[5:]
with open(manifest_path, "rb") as f:
    doc = tomllib.load(f)

prefix = dist_server.rstrip("/") + "/"
needed: list[tuple[str, str]] = []
if need_host == "1":
    for pkg in doc["profiles"]["minimal"]:
        targets = doc["pkg"][pkg]["target"]
        if host in targets and targets[host].get("available"):
            needed.append((pkg, host))
        elif "*" in targets and targets["*"].get("available"):
            needed.append((pkg, "*"))
for target in extra_targets:
    needed.append(("rust-std", target))

seen: set[tuple[str, str]] = set()
for pkg, t in needed:
    if (pkg, t) in seen:
        continue
    seen.add((pkg, t))
    info = doc["pkg"][pkg]["target"].get(t)
    if not info or not info.get("available"):
        sys.exit(f"pinned Rust manifest missing component {pkg} for target {t}")
    if info.get("xz_url") and info.get("xz_hash"):
        url, sha = info["xz_url"], info["xz_hash"]
    elif info.get("url") and info.get("hash"):
        url, sha = info["url"], info["hash"]
    else:
        sys.exit(f"pinned Rust manifest entry {pkg}/{t} missing url or sha256")
    if not url.startswith(prefix):
        sys.exit(f"component URL {url!r} is outside pinned dist_server {prefix!r}")
    if not re.fullmatch(r"[0-9a-f]{64}", sha):
        sys.exit(f"invalid sha256 {sha!r} for component {pkg}/{t}")
    rel = urlparse(url).path.lstrip("/")
    if not rel.startswith("dist/"):
        sys.exit(f"unexpected component dist path {rel!r} for {pkg}/{t}")
    print(f"{pkg}\t{t}\t{url}\t{sha}\t{rel}")
PY

	while IFS=$'\t' read -r _pkg _t url sha rel; do
		dest="$DL_DIR/${sha}-$(basename "$url")"
		fetch_verified "$url" "$dest" "$sha"
		mkdir -p "$LOCAL_RUST_DIST/$(dirname "$rel")"
		ln -sf "$dest" "$LOCAL_RUST_DIST/$rel"
	done < "$COMPONENTS_TSV"

	if [[ "$NEED_HOST_TOOLCHAIN" -eq 1 ]]; then
		if ! RUSTUP_DIST_SERVER="file://$LOCAL_RUST_DIST" "$RUSTUP_BIN" toolchain install "$RUST_CHANNEL" --profile minimal --no-self-update; then
			rm -rf "$LOCAL_RUST_DIST"
			die "rustup toolchain install $RUST_CHANNEL failed against pinned manifest"
		fi
	fi
	for triple in ${NEED_TARGET_STDS[@]+"${NEED_TARGET_STDS[@]}"}; do
		if ! RUSTUP_DIST_SERVER="file://$LOCAL_RUST_DIST" "$RUSTUP_BIN" target add --toolchain "$RUST_CHANNEL" "$triple"; then
			rm -rf "$LOCAL_RUST_DIST"
			die "rustup target add $triple failed against pinned manifest"
		fi
	done
	rm -rf "$LOCAL_RUST_DIST"
fi

# Verify installed rustup update-hash matches the pinned dist manifest hash.
RUSTUP_UPDATE_HASH_FILE="$RUSTUP_HOME/update-hashes/${RUST_CHANNEL}-${HOST_TRIPLE}"
[[ -f "$RUSTUP_UPDATE_HASH_FILE" ]] || die "missing rustup update-hash file: $RUSTUP_UPDATE_HASH_FILE"
ACTUAL_RUSTUP_HASH="$(tr -d '[:space:]' < "$RUSTUP_UPDATE_HASH_FILE")"
EXPECTED_RUSTUP_HASH="${RUST_DIST_MANIFEST_SHA256:0:20}"
if [[ "$ACTUAL_RUSTUP_HASH" != "$EXPECTED_RUSTUP_HASH" ]]; then
	die "rustup manifest hash mismatch in $RUSTUP_UPDATE_HASH_FILE: expected $EXPECTED_RUSTUP_HASH, got $ACTUAL_RUSTUP_HASH"
fi
for triple in "${BUILD_TARGETS[@]}"; do
	if [[ "$triple" != "$HOST_TRIPLE" ]]; then
		"$RUSTUP_BIN" target list --installed --toolchain "$RUST_CHANNEL" | grep -x "$triple" >/dev/null \
			|| die "rustup target $triple is not installed in $RUSTUP_HOME"
	fi
done

TOOLCHAIN_CARGO="$("$RUSTUP_BIN" which --toolchain "$RUST_CHANNEL" cargo)"
TOOLCHAIN_BIN="$(dirname "$TOOLCHAIN_CARGO")"
export PATH="$TOOLCHAIN_BIN:$PATH"
export CARGO="$TOOLCHAIN_BIN/cargo"
export RUSTC="$TOOLCHAIN_BIN/rustc"
export RUSTUP_TOOLCHAIN="$RUST_CHANNEL"

# Generate PanTerm's multi-size .icns icon once from the verified 512px PNG.
ICNS_PATH="$WORK_DIR/panterm.icns"
log "generating PanTerm macOS .icns icon"
"$PYTHON" -S "$SCRIPT_DIR/make-icns.py" \
	--source "$PANTERM_DIR/brand/panterm-512.png" \
	--output "$ICNS_PATH"

verify_bundle_tree() {
	local app_dir="$1"
	"$PYTHON" -S - "$app_dir" <<'PY'
import os, sys

app_dir = sys.argv[1]
rio_hits: list[str] = []
dsym_hits: list[str] = []
for root, dirs, files in os.walk(app_dir):
    for name in dirs + files:
        rel = os.path.relpath(os.path.join(root, name), app_dir)
        lower = name.lower()
        if "rio" in lower:
            rio_hits.append(rel)
        if lower.endswith(".dsym"):
            dsym_hits.append(rel)
if rio_hits:
    sys.exit(f"bundle contains forbidden 'rio' filename(s): {rio_hits}")
if dsym_hits:
    sys.exit(f"bundle contains unexpected .dSYM entry(ies): {dsym_hits}")
PY
}

verify_macho_deps() {
	local bin="$1"
	local expected_arch="$2"
	local actual_archs
	actual_archs="$(lipo -archs "$bin")"
	if [[ "$actual_archs" != "$expected_arch" ]]; then
		die "Mach-O arch mismatch for $bin: expected '$expected_arch', got '$actual_archs'"
	fi
	"$PYTHON" -S - "$bin" <<'PY'
import subprocess, sys

bin_path = sys.argv[1]
out = subprocess.check_output(["otool", "-L", bin_path], text=True)
lines = [line.strip() for line in out.splitlines()[1:] if line.strip()]
if not lines:
    sys.exit(f"otool -L returned no linked libraries for {bin_path}")
bad: list[str] = []
deps: list[str] = []
for line in lines:
    dep = line.split(" (", 1)[0].strip()
    deps.append(dep)
    if not (dep.startswith("/System/Library/") or dep.startswith("/usr/lib/")):
        bad.append(dep)
if bad:
    sys.exit(f"non-system macOS dylib dependency detected in {bin_path}: {bad}")
print(f"Mach-O dylibs OK ({len(deps)} system libraries, zero Homebrew/local links)")
PY
}

verify_archive_members() {
	local archive="$1"
	"$PYTHON" -S - "$archive" <<'PY'
import sys, tarfile

archive = sys.argv[1]
with tarfile.open(archive, "r:gz") as tf:
    members = tf.getmembers()
names = [m.name for m in members]
if not names:
    sys.exit(f"archive {archive} is empty")
bad = [n for n in names if not (n == "PanTerm.app" or n.startswith("PanTerm.app/"))]
if bad:
    sys.exit(f"archive {archive} contains entries outside PanTerm.app/: {bad[:10]}")
junk = [n for n in names if "/._" in n or n.startswith("._") or n.endswith(".DS_Store")]
if junk:
    sys.exit(f"archive {archive} contains macOS metadata junk: {junk[:10]}")
required = {
    "PanTerm.app/Contents/Info.plist",
    "PanTerm.app/Contents/PkgInfo",
    "PanTerm.app/Contents/MacOS/panterm",
    "PanTerm.app/Contents/Resources/panterm.icns",
    "PanTerm.app/Contents/_CodeSignature/CodeResources",
}
missing = sorted(required - set(names))
if missing:
    sys.exit(f"archive {archive} missing required bundle member(s): {missing}")
by_name = {m.name: m for m in members}
exe = by_name["PanTerm.app/Contents/MacOS/panterm"]
if not exe.isfile() or (exe.mode & 0o111) == 0:
    sys.exit(f"archive {archive}: PanTerm.app/Contents/MacOS/panterm is not an executable file (mode={oct(exe.mode)})")
print(f"archive layout OK ({len(names)} entries under PanTerm.app/)")
PY
}

smoke_panterm_binary() {
	local bin="$1"
	local label="$2"
	local use_rosetta="${3:-0}"
	local expected="panterm ${PANTERM_VERSION}"
	local actual
	if [[ "$use_rosetta" == "1" ]]; then
		actual="$(arch -x86_64 "$bin" --version)"
	else
		actual="$("$bin" --version)"
	fi
	actual="$(printf '%s' "$actual" | tr -d '\r' | head -n 1)"
	if [[ "$actual" != "$expected" ]]; then
		die "smoke failed ($label): expected '$expected', got '$actual'"
	fi
	log "smoke OK ($label): $actual"
}

TAR_CLEAN_FLAGS=()
TAR_HELP="$(tar --help 2>&1 || true)"
case "$TAR_HELP" in
	*--no-xattrs*) TAR_CLEAN_FLAGS+=("--no-xattrs") ;;
esac
case "$TAR_HELP" in
	*--no-mac-metadata*) TAR_CLEAN_FLAGS+=("--no-mac-metadata") ;;
esac

PRODUCED_ARCHIVES=()

for triple in "${BUILD_TARGETS[@]}"; do
	case "$triple" in
		aarch64-apple-darwin)
			arch_label="darwin-arm64"
			expected_macho_arch="arm64"
			deploy_target="11.0"
			min_os_version="11.0"
			;;
		x86_64-apple-darwin)
			arch_label="darwin-x64"
			expected_macho_arch="x86_64"
			deploy_target="10.15"
			min_os_version="10.15.7"
			;;
		*)
			die "unexpected target triple: $triple"
			;;
	esac

	log "building $triple ($arch_label, Rust $RUST_CHANNEL, MACOSX_DEPLOYMENT_TARGET=$deploy_target)"
	BUILD_START="$(date +%s)"
	(
		cd "$SRC_DIR"
		MACOSX_DEPLOYMENT_TARGET="$deploy_target" \
			"$TOOLCHAIN_CARGO" build --release -p rioterm --features wgpu --locked --target "$triple"
	)
	BUILD_END="$(date +%s)"
	log "cargo build $triple completed in $((BUILD_END - BUILD_START))s"

	BIN="$CARGO_TARGET_DIR/$triple/release/panterm"
	[[ -f "$BIN" ]] || die "expected binary missing: $BIN"
	verify_macho_deps "$BIN" "$expected_macho_arch"

	# Assemble PanTerm.app in a clean per-target staging directory.
	STAGE_DIR="$WORK_DIR/stage-$arch_label"
	APP_DIR="$STAGE_DIR/PanTerm.app"
	rm -rf "$STAGE_DIR"
	mkdir -p \
		"$APP_DIR/Contents/MacOS" \
		"$APP_DIR/Contents/Resources/licenses"

	cp "$BIN" "$APP_DIR/Contents/MacOS/panterm"
	chmod 0755 "$APP_DIR/Contents/MacOS/panterm"

	"$PYTHON" -S "$SCRIPT_DIR/render-plist.py" \
		--template "$PANTERM_DIR/brand/Info.plist" \
		--lock "$LOCK_FILE" \
		--min-os "$min_os_version" \
		--output "$APP_DIR/Contents/Info.plist"
	chmod 0644 "$APP_DIR/Contents/Info.plist"
	plutil -lint "$APP_DIR/Contents/Info.plist"

	printf 'APPL????' > "$APP_DIR/Contents/PkgInfo"
	chmod 0644 "$APP_DIR/Contents/PkgInfo"

	cp "$ICNS_PATH" "$APP_DIR/Contents/Resources/panterm.icns"
	chmod 0644 "$APP_DIR/Contents/Resources/panterm.icns"

	cp "$SRC_DIR/LICENSE" "$APP_DIR/Contents/Resources/licenses/LICENSE"
	cp "$PANTERM_DIR/brand/fonts/LICENSE-JetBrainsMono.txt" "$APP_DIR/Contents/Resources/licenses/LICENSE-JetBrainsMono.txt"
	cp "$PANTERM_DIR/brand/fonts/LICENSE-DejaVu.txt" "$APP_DIR/Contents/Resources/licenses/LICENSE-DejaVu.txt"
	cp "$PANTERM_DIR/brand/fonts/LICENSE-NerdFonts.txt" "$APP_DIR/Contents/Resources/licenses/LICENSE-NerdFonts.txt"
	cp "$PANTERM_DIR/brand/fonts/NOTICE-NerdFonts-Components.txt" "$APP_DIR/Contents/Resources/licenses/NOTICE-NerdFonts-Components.txt"
	chmod 0644 "$APP_DIR/Contents/Resources/licenses/"*

	verify_bundle_tree "$APP_DIR"

	# Ad-hoc codesign PanTerm.app and verify strict signature integrity.
	log "ad-hoc codesigning $arch_label PanTerm.app"
	codesign --remove-signature "$APP_DIR" >/dev/null 2>&1 || true
	codesign --force --deep --sign - "$APP_DIR"
	codesign --verify --deep --strict --verbose=2 "$APP_DIR"

	# Package PanTerm.app as panterm-<version>-darwin-<arch>.tar.gz without macOS AppleDouble junk.
	ARCHIVE_NAME="panterm-${PANTERM_VERSION}-${arch_label}.tar.gz"
	ARCHIVE_TMP="$OUT_DIR/.${ARCHIVE_NAME}.tmp.$$"
	ARCHIVE_OUT="$OUT_DIR/${ARCHIVE_NAME}"
	rm -f "$ARCHIVE_TMP"
	COPYFILE_DISABLE=1 tar ${TAR_CLEAN_FLAGS[@]+"${TAR_CLEAN_FLAGS[@]}"} -czf "$ARCHIVE_TMP" -C "$STAGE_DIR" PanTerm.app
	verify_archive_members "$ARCHIVE_TMP"
	mv -f "$ARCHIVE_TMP" "$ARCHIVE_OUT"

	# Round-trip unpack verification: prove the shipped tarball preserves codesign and runs.
	VERIFY_DIR="$WORK_DIR/verify-$arch_label"
	rm -rf "$VERIFY_DIR"
	mkdir -p "$VERIFY_DIR"
	tar -xzf "$ARCHIVE_OUT" -C "$VERIFY_DIR"
	codesign --verify --deep --strict "$VERIFY_DIR/PanTerm.app"

	if [[ "$triple" == "$HOST_TRIPLE" ]]; then
		smoke_panterm_binary "$VERIFY_DIR/PanTerm.app/Contents/MacOS/panterm" "$arch_label native"
	elif [[ "$triple" == "x86_64-apple-darwin" && "$HOST_TRIPLE" == "aarch64-apple-darwin" ]]; then
		if arch -x86_64 /usr/bin/true >/dev/null 2>&1; then
			smoke_panterm_binary "$VERIFY_DIR/PanTerm.app/Contents/MacOS/panterm" "$arch_label via Rosetta" 1
		else
			log "skipping execution smoke for $arch_label (Rosetta not installed on arm64 host; Mach-O/dylib/codesign verified)"
		fi
	else
		log "skipping execution smoke for cross target $arch_label on $HOST_TRIPLE (Mach-O/dylib/codesign verified)"
	fi

	rm -rf "$VERIFY_DIR"
	PRODUCED_ARCHIVES+=("$ARCHIVE_OUT")
	log "archive ready: $ARCHIVE_OUT ($(sha256_of "$ARCHIVE_OUT"))"
done

log "macOS PanTerm build complete:"
for archive in ${PRODUCED_ARCHIVES[@]+"${PRODUCED_ARCHIVES[@]}"}; do
	shasum -a 256 "$archive"
done
