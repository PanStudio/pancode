#!/usr/bin/env bash
# SPDX-License-Identifier: LicenseRef-PanCode-1.0
# SPDX-FileCopyrightText: 2026 Anthony Kougkas
# Build PanTerm from pinned upstream Rio sources and the apps/panterm patch queue.
#
# All clones, toolchains, caches, and intermediate build artifacts stay inside
# --work-dir; verified deliverables land in --out-dir. Nothing is written to
# the repository checkout, ~/.cargo, ~/.rustup, or system /tmp.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd -P)"
LOCK_FILE="$SCRIPT_DIR/upstream.lock"

TARGET=""
WORK_DIR=""
OUT_DIR=""
ACCEPT_MS_CRT_SDK_LICENSE=0

usage() {
	cat <<'EOF'
Usage: apps/panterm/build.sh --target <triple> --work-dir <dir> --out-dir <dir> [options]

Build PanTerm for a pinned target from apps/panterm/upstream.lock and apps/panterm/patches/.

Supported targets (pinned in apps/panterm/upstream.lock):
  x86_64-pc-windows-msvc     Cross-compile Windows x64 from Linux x64
                             (requires --accept-ms-crt-sdk-license)
  x86_64-unknown-linux-gnu   Build native Linux x64

Required arguments:
  --target <triple>          Target triple to build (unpinned targets are refused)
  --work-dir <dir>           Isolated work directory outside the repository
                             (holds TMPDIR, CARGO_HOME, RUSTUP_HOME, XWIN_CACHE_DIR,
                              XDG_CACHE_HOME, downloads, patched source, and target/)
  --out-dir <dir>            Output directory outside the repository for the artifact

Conditional required arguments:
  --accept-ms-crt-sdk-license
                             Required for x86_64-pc-windows-msvc. Explicitly accepts the
                             Microsoft Visual Studio and Windows SDK EULA on the caller's
                             behalf when cargo-xwin downloads build-time CRT/SDK headers
                             and import libraries (never redistributed).

Options:
  -h, --help                 Show this help message
EOF
}

die() {
	printf 'panterm build: error: %s\n' "$*" >&2
	exit 1
}

log() {
	printf 'panterm build: %s\n' "$*"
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
		--accept-ms-crt-sdk-license)
			ACCEPT_MS_CRT_SDK_LICENSE=1
			shift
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

[[ -n "$TARGET" ]] || die "missing required --target"
[[ -n "$WORK_DIR" ]] || die "missing required --work-dir"
[[ -n "$OUT_DIR" ]] || die "missing required --out-dir"
[[ -f "$LOCK_FILE" ]] || die "missing lock file: $LOCK_FILE"

case "$TARGET" in
	x86_64-pc-windows-msvc)
		if [[ "$ACCEPT_MS_CRT_SDK_LICENSE" -ne 1 ]]; then
			die "target x86_64-pc-windows-msvc downloads the Microsoft Visual Studio CRT and Windows 11 SDK via cargo-xwin, which accepts Microsoft's EULA on your behalf; re-run with --accept-ms-crt-sdk-license to accept explicitly"
		fi
		;;
	x86_64-unknown-linux-gnu)
		;;
	*)
		die "unsupported or unpinned target '$TARGET'; supported targets are x86_64-pc-windows-msvc and x86_64-unknown-linux-gnu"
		;;
esac

HOST_OS="$(uname -s)"
HOST_ARCH="$(uname -m)"
if [[ "$HOST_OS" != "Linux" || "$HOST_ARCH" != "x86_64" ]]; then
	die "pinned toolchain inputs in upstream.lock target a Linux x86_64 build host (found $HOST_OS $HOST_ARCH)"
fi

for cmd in git curl tar unzip python3 sha256sum; do
	command -v "$cmd" >/dev/null 2>&1 || die "required host tool not found on PATH: $cmd"
done

# Canonicalize paths BEFORE mkdir so rejected paths never create directories.
resolve_path_strict() {
	python3 - "$1" <<'PY'
import os, sys
print(os.path.realpath(os.path.abspath(sys.argv[1])))
PY
}

WORK_DIR="$(resolve_path_strict "$WORK_DIR")"
OUT_DIR="$(resolve_path_strict "$OUT_DIR")"
ARTIFACT_DIR="$OUT_DIR/panterm-$TARGET"

validate_isolated_paths() {
	local work="$1"
	local out="$2"
	local artifact="$3"

	[[ "$work" != "/" ]] || die "--work-dir must not be /"
	[[ "$out" != "/" ]] || die "--out-dir must not be /"

	# Guard: never allow clones, toolchains, or artifacts inside the git checkout.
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

	# Guard: never allow the git checkout to sit inside --work-dir (or its staging tree)
	# or inside --out-dir's artifact directory, so rm -rf can never delete the checkout.
	case "$REPO_ROOT" in
		"$work"|"$work"/*)
			die "repository checkout ($REPO_ROOT) must not be inside --work-dir ($work)"
			;;
		"$artifact"|"$artifact"/*)
			die "repository checkout ($REPO_ROOT) must not be inside artifact directory ($artifact)"
			;;
	esac
	case "$SCRIPT_DIR" in
		"$work"|"$work"/*)
			die "script directory ($SCRIPT_DIR) must not be inside --work-dir ($work)"
			;;
		"$artifact"|"$artifact"/*)
			die "script directory ($SCRIPT_DIR) must not be inside artifact directory ($artifact)"
			;;
	esac
}

validate_isolated_paths "$WORK_DIR" "$OUT_DIR" "$ARTIFACT_DIR"

mkdir -p "$WORK_DIR" "$OUT_DIR"
WORK_DIR="$(cd "$WORK_DIR" && pwd -P)"
OUT_DIR="$(cd "$OUT_DIR" && pwd -P)"
ARTIFACT_DIR="$OUT_DIR/panterm-$TARGET"
validate_isolated_paths "$WORK_DIR" "$OUT_DIR" "$ARTIFACT_DIR"

# Parse upstream.lock into shell variables with zero hardcoded pins.
eval "$(python3 - "$LOCK_FILE" <<'PY'
import shlex, sys, tomllib

with open(sys.argv[1], "rb") as f:
    lock = tomllib.load(f)

pairs = {
    "PANTERM_VERSION": lock["panterm"]["version"],
    "PANTERM_PRODUCT_NAME": lock["panterm"]["product_name"],
    "PANTERM_WINDOW_TITLE": lock["panterm"]["window_title"],
    "PANTERM_COMPANY_NAME": lock["panterm"]["company_name"],
    "PANTERM_APP_ID": lock["panterm"]["app_id"],
    "PANTERM_BUNDLE_IDENTIFIER": lock["panterm"]["bundle_identifier"],
    "UPSTREAM_REPO": lock["upstream"]["repo"],
    "UPSTREAM_TAG": lock["upstream"]["tag"],
    "UPSTREAM_SHA": lock["upstream"]["sha"],
    "RUST_DIST_SERVER": lock["tools"]["rust"]["dist_server"],
    "RUST_DIST_MANIFEST_SHA256": lock["tools"]["rust"]["dist_manifest_sha256"],
    "CARGO_XWIN_VERSION": lock["tools"]["cargo_xwin"]["version"],
    "CARGO_XWIN_URL": lock["tools"]["cargo_xwin"]["url"],
    "CARGO_XWIN_SHA256": lock["tools"]["cargo_xwin"]["sha256"],
    "LLVM_VERSION": lock["tools"]["llvm"]["version"],
    "LLVM_URL": lock["tools"]["llvm"]["url"],
    "LLVM_SHA256": lock["tools"]["llvm"]["sha256"],
    "GLSLANG_VERSION": lock["tools"]["glslang"]["version"],
    "GLSLANG_URL": lock["tools"]["glslang"]["url"],
    "GLSLANG_SHA256": lock["tools"]["glslang"]["sha256"],
    "CARGO_ZIGBUILD_VERSION": lock["tools"]["cargo_zigbuild"]["version"],
    "CARGO_ZIGBUILD_URL": lock["tools"]["cargo_zigbuild"]["url"],
    "CARGO_ZIGBUILD_SHA256": lock["tools"]["cargo_zigbuild"]["sha256"],
    "ZIG_VERSION": lock["tools"]["zig"]["version"],
    "ZIG_URL": lock["tools"]["zig"]["url"],
    "ZIG_SHA256": lock["tools"]["zig"]["sha256"],
    "LINUX_GLIBC_FLOOR": lock["linux"]["glibc_floor"],
    "LOCK_XWIN_VERSION": lock["tools"]["xwin"]["version"],
    "LOCK_XWIN_SDK_VERSION": lock["tools"]["xwin"]["sdk_version"],
    "LOCK_XWIN_CRT_VERSION": lock["tools"]["xwin"]["crt_version"],
    "LOCK_XWIN_CHANNEL_URL": lock["tools"]["xwin"]["channel_url"],
    "LOCK_XWIN_PAYLOADS_SHA256": lock["tools"]["xwin"]["payloads_sha256"],
    "LOCK_XWIN_SPLAT_SHA256": lock["tools"]["xwin"]["splat_sha256"],
    "CONPTY_VERSION": lock["packages"]["conpty"]["version"],
    "CONPTY_URL": lock["packages"]["conpty"]["url"],
    "CONPTY_SHA256": lock["packages"]["conpty"]["sha256"],
    "CONPTY_DLL_MEMBER": lock["packages"]["conpty"]["conpty_dll_member"],
    "CONPTY_DLL_SHA256": lock["packages"]["conpty"]["conpty_dll_sha256"],
    "OPENCONSOLE_X64_MEMBER": lock["packages"]["conpty"]["openconsole_x64_member"],
    "OPENCONSOLE_X64_SHA256": lock["packages"]["conpty"]["openconsole_x64_sha256"],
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
# Never set global RUSTFLAGS: upstream's .cargo/config.toml sets target-specific flags.
unset RUSTFLAGS

verify_sha256() {
	local file="$1"
	local expected="$2"
	local actual
	actual="$(sha256sum "$file" | awk '{print $1}')"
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

# Locate host rustup binary (read-only); all writes go to RUSTUP_HOME inside WORK_DIR.
RUSTUP_BIN=""
if command -v rustup >/dev/null 2>&1; then
	RUSTUP_BIN="$(command -v rustup)"
elif [[ -x "${HOME:-}/.cargo/bin/rustup" ]]; then
	RUSTUP_BIN="$HOME/.cargo/bin/rustup"
else
	die "rustup not found on PATH or in ~/.cargo/bin/rustup"
fi

# 1. Verify committed brand icons match site/assets/brand/pancode-mark.png.
log "verifying brand icons against site/assets/brand/pancode-mark.png"
python3 -S "$SCRIPT_DIR/scripts/generate-icons.py" --check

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
done < <(LC_ALL=C find "$SCRIPT_DIR/patches" -maxdepth 1 -type f -name '*.patch' | sort)
[[ ${#PATCH_FILES[@]} -gt 0 ]] || die "no patches found under $SCRIPT_DIR/patches"

for patch_file in "${PATCH_FILES[@]}"; do
	log "applying patch $(basename "$patch_file")"
	git -C "$SRC_DIR" apply --check "$patch_file" || die "patch failed check: $(basename "$patch_file")"
	git -C "$SRC_DIR" apply "$patch_file" || die "patch failed to apply: $(basename "$patch_file")"
done

# 4. Stage lock file, brand icon, and pinned embedded primary + fallback fonts into the patched source tree.
cp "$LOCK_FILE" "$SRC_DIR/panterm.lock"
cp "$SCRIPT_DIR/brand/panterm.ico" "$SRC_DIR/frontends/rioterm/src/router/resources/images/panterm-logo.ico"

JB_ARCHIVE="$DL_DIR/JetBrainsMono-${JB_SHA256}.tar.xz"
DEJAVU_ARCHIVE="$DL_DIR/dejavu-fonts-ttf-${DEJAVU_SHA256}.tar.bz2"
fetch_verified "$JB_URL" "$JB_ARCHIVE" "$JB_SHA256"
fetch_verified "$DEJAVU_URL" "$DEJAVU_ARCHIVE" "$DEJAVU_SHA256"

FONT_STAGE="$SRC_DIR/sugarloaf/src/font/resources/PanTerm"
mkdir -p "$FONT_STAGE"
tar -xJf "$JB_ARCHIVE" -O "$JB_REGULAR_MEMBER" > "$FONT_STAGE/JetBrainsMonoNerdFontMono-Regular.ttf"
verify_sha256 "$FONT_STAGE/JetBrainsMonoNerdFontMono-Regular.ttf" "$JB_REGULAR_SHA256"
tar -xJf "$JB_ARCHIVE" -O "$JB_BOLD_MEMBER" > "$FONT_STAGE/JetBrainsMonoNerdFontMono-Bold.ttf"
verify_sha256 "$FONT_STAGE/JetBrainsMonoNerdFontMono-Bold.ttf" "$JB_BOLD_SHA256"
tar -xJf "$JB_ARCHIVE" -O "$JB_ITALIC_MEMBER" > "$FONT_STAGE/JetBrainsMonoNerdFontMono-Italic.ttf"
verify_sha256 "$FONT_STAGE/JetBrainsMonoNerdFontMono-Italic.ttf" "$JB_ITALIC_SHA256"
tar -xJf "$JB_ARCHIVE" -O "$JB_BOLD_ITALIC_MEMBER" > "$FONT_STAGE/JetBrainsMonoNerdFontMono-BoldItalic.ttf"
verify_sha256 "$FONT_STAGE/JetBrainsMonoNerdFontMono-BoldItalic.ttf" "$JB_BOLD_ITALIC_SHA256"
JB_LICENSE_TMP="$TMPDIR/OFL.$$.txt"
tar -xJf "$JB_ARCHIVE" -O "$JB_LICENSE_MEMBER" > "$JB_LICENSE_TMP"
verify_sha256 "$JB_LICENSE_TMP" "$JB_LICENSE_SHA256"
verify_sha256 "$SCRIPT_DIR/brand/fonts/LICENSE-JetBrainsMono.txt" "$JB_LICENSE_SHA256"
rm -f "$JB_LICENSE_TMP"
tar -xjf "$DEJAVU_ARCHIVE" -O "$DEJAVU_MONO_MEMBER" > "$FONT_STAGE/DejaVuSansMono.ttf"
verify_sha256 "$FONT_STAGE/DejaVuSansMono.ttf" "$DEJAVU_MONO_SHA256"
tar -xjf "$DEJAVU_ARCHIVE" -O "$DEJAVU_SANS_MEMBER" > "$FONT_STAGE/DejaVuSans.ttf"
verify_sha256 "$FONT_STAGE/DejaVuSans.ttf" "$DEJAVU_SANS_SHA256"

# 5. Enforce zero gaps against PanCode's derived glyph repertoire.
log "checking embedded font coverage against PanCode glyph repertoire"
python3 -S "$SCRIPT_DIR/scripts/check-glyphs.py" \
	--repo "$REPO_ROOT" \
	--font "$FONT_STAGE/JetBrainsMonoNerdFontMono-Regular.ttf" \
	--font "$FONT_STAGE/DejaVuSansMono.ttf" \
	--font "$FONT_STAGE/DejaVuSans.ttf"

# 6. Install the exact Rust toolchain declared by upstream's rust-toolchain.toml
# from the SHA-256-pinned Rust dist manifest into a manifest-keyed RUSTUP_HOME.
RUST_CHANNEL="$(python3 - "$SRC_DIR/rust-toolchain.toml" <<'PY'
import sys, tomllib
with open(sys.argv[1], "rb") as f:
    print(tomllib.load(f)["toolchain"]["channel"])
PY
)"
[[ -n "$RUST_CHANNEL" ]] || die "could not read toolchain.channel from $SRC_DIR/rust-toolchain.toml"

HOST_TRIPLE="x86_64-unknown-linux-gnu"
RUST_MANIFEST_URL="${RUST_DIST_SERVER%/}/dist/channel-rust-${RUST_CHANNEL}.toml"
RUST_MANIFEST_FILE="$DL_DIR/channel-rust-${RUST_CHANNEL}-${RUST_DIST_MANIFEST_SHA256}.toml"
fetch_verified "$RUST_MANIFEST_URL" "$RUST_MANIFEST_FILE" "$RUST_DIST_MANIFEST_SHA256"

export RUSTUP_HOME="$TOOLS_DIR/rust-${RUST_CHANNEL}-${RUST_DIST_MANIFEST_SHA256}"
mkdir -p "$RUSTUP_HOME"
log "ensuring pinned Rust toolchain $RUST_CHANNEL (manifest ${RUST_DIST_MANIFEST_SHA256:0:12}) in $RUSTUP_HOME"

NEED_HOST_TOOLCHAIN=0
if ! "$RUSTUP_BIN" toolchain list | awk '{print $1}' | grep -qx "${RUST_CHANNEL}-${HOST_TRIPLE}"; then
	NEED_HOST_TOOLCHAIN=1
fi
NEED_TARGET_STD=0
if [[ "$TARGET" != "$HOST_TRIPLE" ]]; then
	if [[ "$NEED_HOST_TOOLCHAIN" -eq 1 ]] || ! "$RUSTUP_BIN" target list --installed --toolchain "$RUST_CHANNEL" | grep -qx "$TARGET"; then
		NEED_TARGET_STD=1
	fi
fi

if [[ "$NEED_HOST_TOOLCHAIN" -eq 1 || "$NEED_TARGET_STD" -eq 1 ]]; then
	LOCAL_RUST_DIST="$TMPDIR/rust-dist.$$"
	rm -rf "$LOCAL_RUST_DIST"
	mkdir -p "$LOCAL_RUST_DIST/dist"
	ln -sf "$RUST_MANIFEST_FILE" "$LOCAL_RUST_DIST/dist/channel-rust-${RUST_CHANNEL}.toml"
	printf '%s  channel-rust-%s.toml\n' "$RUST_DIST_MANIFEST_SHA256" "$RUST_CHANNEL" \
		> "$LOCAL_RUST_DIST/dist/channel-rust-${RUST_CHANNEL}.toml.sha256"

	COMPONENTS_TSV="$LOCAL_RUST_DIST/components.tsv"
	python3 - "$RUST_MANIFEST_FILE" "$RUST_DIST_SERVER" "$HOST_TRIPLE" "$TARGET" "$NEED_HOST_TOOLCHAIN" "$NEED_TARGET_STD" <<'PY' > "$COMPONENTS_TSV"
import re, sys, tomllib
from urllib.parse import urlparse

manifest_path, dist_server, host, target, need_host, need_target = sys.argv[1:7]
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
if need_target == "1":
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
	if [[ "$NEED_TARGET_STD" -eq 1 ]]; then
		if ! RUSTUP_DIST_SERVER="file://$LOCAL_RUST_DIST" "$RUSTUP_BIN" target add --toolchain "$RUST_CHANNEL" "$TARGET"; then
			rm -rf "$LOCAL_RUST_DIST"
			die "rustup target add $TARGET failed against pinned manifest"
		fi
	fi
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
if [[ "$TARGET" != "$HOST_TRIPLE" ]]; then
	"$RUSTUP_BIN" target list --installed --toolchain "$RUST_CHANNEL" | grep -qx "$TARGET" \
		|| die "rustup target $TARGET is not installed in $RUSTUP_HOME"
fi

TOOLCHAIN_CARGO="$("$RUSTUP_BIN" which --toolchain "$RUST_CHANNEL" cargo)"
TOOLCHAIN_BIN="$(dirname "$TOOLCHAIN_CARGO")"

verify_xwin_manifest_and_payloads() {
	local vsman_path="$1"
	local crt_ver="$2"
	local sdk_ver="$3"
	local expected_payloads_sha="$4"
	python3 - "$vsman_path" "$crt_ver" "$sdk_ver" "$expected_payloads_sha" <<'PY'
import hashlib, json, re, sys

vsman_path, crt_ver, sdk_ver, expected_sha = sys.argv[1:5]
with open(vsman_path, "r", encoding="utf-8") as f:
    doc = json.load(f)

by_id = {p.get("id"): p for p in doc.get("packages", [])}
crt_ids = [
    f"Microsoft.VC.{crt_ver}.CRT.Headers.base",
    f"Microsoft.VC.{crt_ver}.CRT.x64.Desktop.base",
    f"Microsoft.VC.{crt_ver}.CRT.x64.Store.base",
]
sdk_id = f"Win11SDK_{sdk_ver}"

required_sdk_msis = [
    "Installers/Universal CRT Headers Libraries and Sources-x86_en-us.msi",
    "Installers/Windows SDK Desktop Headers x64-x86_en-us.msi",
    "Installers/Windows SDK Desktop Headers x86-x86_en-us.msi",
    "Installers/Windows SDK Desktop Libs x64-x86_en-us.msi",
    "Installers/Windows SDK OnecoreUap Headers x64-x86_en-us.msi",
    "Installers/Windows SDK OnecoreUap Headers x86-x86_en-us.msi",
    "Installers/Windows SDK for Windows Store Apps Headers OnecoreUap-x86_en-us.msi",
    "Installers/Windows SDK for Windows Store Apps Headers-x86_en-us.msi",
    "Installers/Windows SDK for Windows Store Apps Libs-x86_en-us.msi",
]

entries: list[tuple[str, str, str]] = []
for pid in crt_ids:
    pkg = by_id.get(pid)
    if not pkg or not pkg.get("payloads"):
        sys.exit(f"pinned VS manifest missing CRT package {pid}")
    for pl in pkg["payloads"]:
        sha = pl.get("sha256", "").lower()
        if not re.fullmatch(r"[0-9a-f]{64}", sha):
            sys.exit(f"invalid sha256 {sha!r} in CRT package {pid}")
        entries.append((pid, pl["fileName"], sha))

sdk_pkg = by_id.get(sdk_id)
if not sdk_pkg or not sdk_pkg.get("payloads"):
    sys.exit(f"pinned VS manifest missing SDK package {sdk_id}")
sdk_files = set()
for pl in sdk_pkg["payloads"]:
    sha = pl.get("sha256", "").lower()
    if not re.fullmatch(r"[0-9a-f]{64}", sha):
        sys.exit(f"invalid sha256 {sha!r} in SDK package {sdk_id}")
    fn = pl["fileName"]
    sdk_files.add(fn)
    entries.append((sdk_id, fn, sha))

missing_msis = [m for m in required_sdk_msis if m not in sdk_files]
if missing_msis:
    sys.exit(f"pinned VS manifest {sdk_id} missing required MSI payload(s): {missing_msis}")

entries.sort()
h = hashlib.sha256()
for pid, fn, sha in entries:
    h.update(f"{pid}\t{fn}\t{sha}\n".encode("utf-8"))
actual_sha = h.hexdigest()
if actual_sha != expected_sha:
    sys.exit(
        f"xwin CRT/SDK manifest payloads sha256 mismatch: expected {expected_sha}, got {actual_sha}"
    )
print(f"xwin manifest payloads OK ({len(entries)} entries, sha256={actual_sha})")
PY
}

verify_xwin_splat_tree() {
	local xwin_root="$1"
	local expected_sha="$2"
	python3 - "$xwin_root" "$expected_sha" <<'PY'
import hashlib, os, sys

root, expected_sha = sys.argv[1:3]
for req in ("DONE", "crt", "sdk"):
    if not os.path.exists(os.path.join(root, req)):
        sys.exit(f"incomplete xwin splat tree at {root}: missing {req}")

h = hashlib.sha256()
files = 0
symlinks = 0
for dirpath, dirnames, filenames in os.walk(root):
    dirnames.sort()
    filenames.sort()
    rel_dir = os.path.relpath(dirpath, root)
    for d in list(dirnames):
        full = os.path.join(dirpath, d)
        if os.path.islink(full):
            rel = os.path.join(rel_dir, d) if rel_dir != "." else d
            h.update(f"L {rel} -> {os.readlink(full)}\n".encode("utf-8"))
            symlinks += 1
            dirnames.remove(d)
    for fn in filenames:
        full = os.path.join(dirpath, fn)
        rel = os.path.join(rel_dir, fn) if rel_dir != "." else fn
        if rel == "DONE":
            with open(full, "r", encoding="utf-8") as f:
                done_lines = sorted(line.strip() for line in f if line.strip())
            h.update(("DONE\n" + "\n".join(done_lines) + "\n").encode("utf-8"))
            continue
        if os.path.islink(full):
            h.update(f"L {rel} -> {os.readlink(full)}\n".encode("utf-8"))
            symlinks += 1
        else:
            fh = hashlib.sha256()
            with open(full, "rb") as f:
                for chunk in iter(lambda: f.read(1 << 20), b""):
                    fh.update(chunk)
            h.update(f"F {rel} {fh.hexdigest()}\n".encode("utf-8"))
            files += 1

actual_sha = h.hexdigest()
if actual_sha != expected_sha:
    sys.exit(
        f"xwin splat tree sha256 mismatch at {root}: expected {expected_sha}, got {actual_sha} "
        f"(files={files}, symlinks={symlinks})"
    )
print(f"xwin splat tree OK (files={files}, symlinks={symlinks}, sha256={actual_sha})")
PY
}

check_no_rio_filenames() {
	local dir="$1"
	local hits
	hits="$(find "$dir" -mindepth 1 -printf '%P\n' | grep -i 'rio' || true)"
	if [[ -n "$hits" ]]; then
		die "artifact under $dir contains 'rio' in filename(s): $hits"
	fi
}

if [[ "$TARGET" == "x86_64-pc-windows-msvc" ]]; then
	# Fetch and extract pinned cargo-xwin into a version+sha256-keyed cache directory.
	CARGO_XWIN_ARCHIVE="$DL_DIR/cargo-xwin-${CARGO_XWIN_VERSION}-${CARGO_XWIN_SHA256}.tar.gz"
	CARGO_XWIN_DIR="$TOOLS_DIR/cargo-xwin-${CARGO_XWIN_VERSION}-${CARGO_XWIN_SHA256}"
	fetch_verified "$CARGO_XWIN_URL" "$CARGO_XWIN_ARCHIVE" "$CARGO_XWIN_SHA256"
	if [[ ! -f "$CARGO_XWIN_DIR/.panterm-ready" || ! -x "$CARGO_XWIN_DIR/cargo-xwin" ]]; then
		log "extracting pinned cargo-xwin ${CARGO_XWIN_VERSION}"
		stage="${CARGO_XWIN_DIR}.stage.$$"
		rm -rf "$stage" "$CARGO_XWIN_DIR"
		mkdir -p "$stage"
		tar -xzf "$CARGO_XWIN_ARCHIVE" -C "$stage" cargo-xwin
		chmod +x "$stage/cargo-xwin"
		: > "$stage/.panterm-ready"
		mv "$stage" "$CARGO_XWIN_DIR"
	fi

	# Fetch and extract only the required LLVM tools and lib/clang into a version+sha256-keyed cache directory.
	LLVM_ARCHIVE="$DL_DIR/LLVM-${LLVM_VERSION}-${LLVM_SHA256}-Linux-X64.tar.xz"
	LLVM_DIR="$TOOLS_DIR/llvm-${LLVM_VERSION}-${LLVM_SHA256}"
	LLVM_PREFIX="LLVM-${LLVM_VERSION}-Linux-X64"
	LLVM_MAJOR="${LLVM_VERSION%%.*}"
	fetch_verified "$LLVM_URL" "$LLVM_ARCHIVE" "$LLVM_SHA256"
	if [[ ! -f "$LLVM_DIR/.panterm-ready" || ! -x "$LLVM_DIR/bin/clang-cl" || ! -x "$LLVM_DIR/bin/llvm-rc" || ! -x "$LLVM_DIR/bin/llvm-readobj" ]]; then
		log "extracting selected LLVM ${LLVM_VERSION} tools and lib/clang"
		stage="${LLVM_DIR}.stage.$$"
		rm -rf "$stage" "$LLVM_DIR"
		mkdir -p "$stage"
		tar -xJf "$LLVM_ARCHIVE" -C "$stage" --strip-components=1 \
			"$LLVM_PREFIX/bin/clang-${LLVM_MAJOR}" \
			"$LLVM_PREFIX/bin/clang" \
			"$LLVM_PREFIX/bin/clang-cl" \
			"$LLVM_PREFIX/bin/lld" \
			"$LLVM_PREFIX/bin/lld-link" \
			"$LLVM_PREFIX/bin/llvm-ar" \
			"$LLVM_PREFIX/bin/llvm-lib" \
			"$LLVM_PREFIX/bin/llvm-dlltool" \
			"$LLVM_PREFIX/bin/llvm-ranlib" \
			"$LLVM_PREFIX/bin/llvm-rc" \
			"$LLVM_PREFIX/bin/llvm-mt" \
			"$LLVM_PREFIX/bin/llvm-readobj" \
			"$LLVM_PREFIX/bin/llvm-objdump" \
			"$LLVM_PREFIX/lib/clang"
		: > "$stage/.panterm-ready"
		mv "$stage" "$LLVM_DIR"
	fi

	# Fetch pinned ConPTY NuGet package.
	CONPTY_NUPKG="$DL_DIR/Microsoft.Windows.Console.ConPTY.${CONPTY_VERSION}-${CONPTY_SHA256}.nupkg"
	fetch_verified "$CONPTY_URL" "$CONPTY_NUPKG" "$CONPTY_SHA256"

	# Populate and post-fetch verify the splatted xwin sysroot (cargo-xwin cannot accept
	# a manifest/payload digest pin directly, so follow the live VS channel to VisualStudio.vsman
	# and verify CRT/SDK payload digests against payloads_sha256 before fetch, and verify
	# the entire splatted xwin/ tree against splat_sha256 after fetch and before every build).
	export XWIN_CACHE_DIR="$WORK_DIR/xwin-cache/vs${LOCK_XWIN_VERSION}-sdk${LOCK_XWIN_SDK_VERSION}-crt${LOCK_XWIN_CRT_VERSION}-${LOCK_XWIN_SPLAT_SHA256}"
	mkdir -p "$WORK_DIR/xwin-cache"

	export PATH="$CARGO_XWIN_DIR:$LLVM_DIR/bin:$TOOLCHAIN_BIN:$PATH"
	export CARGO="$TOOLCHAIN_BIN/cargo"
	export RUSTC="$TOOLCHAIN_BIN/rustc"
	export RUSTUP_TOOLCHAIN="$RUST_CHANNEL"
	export XWIN_VERSION="$LOCK_XWIN_VERSION"
	export XWIN_SDK_VERSION="$LOCK_XWIN_SDK_VERSION"
	export XWIN_CRT_VERSION="$LOCK_XWIN_CRT_VERSION"
	export XWIN_ARCH="x86_64"
	export PANTERM_LLVM_RC="$LLVM_DIR/bin/llvm-rc"

	if [[ ! -f "$XWIN_CACHE_DIR/.panterm-ready" || ! -f "$XWIN_CACHE_DIR/xwin/DONE" ]]; then
		log "fetching live VS channel manifest before cargo-xwin cache xwin"
		VS_CHANNEL_TMP="$TMPDIR/vs-channel.$$.json"
		XWIN_VSMAN_TMP="$TMPDIR/VisualStudio.$$.vsman"
		rm -f "$VS_CHANNEL_TMP" "$XWIN_VSMAN_TMP"
		if ! curl --fail --location --silent --show-error --retry 3 --retry-delay 2 --output "$VS_CHANNEL_TMP" "$LOCK_XWIN_CHANNEL_URL"; then
			rm -f "$VS_CHANNEL_TMP"
			die "failed to fetch live VS channel from $LOCK_XWIN_CHANNEL_URL"
		fi
		LIVE_XWIN_MANIFEST_URL="$(python3 - "$VS_CHANNEL_TMP" <<'PY'
import json, sys

with open(sys.argv[1], "r", encoding="utf-8") as f:
    doc = json.load(f)
urls = [
    pl["url"]
    for item in doc.get("channelItems", [])
    if item.get("type") == "Manifest" and item.get("id") == "Microsoft.VisualStudio.Manifests.VisualStudio"
    for pl in item.get("payloads", [])
    if isinstance(pl.get("url"), str) and pl["url"].startswith("https://")
]
if not urls:
    sys.exit("live VS channel JSON missing Microsoft.VisualStudio.Manifests.VisualStudio HTTPS payload URL")
print(urls[0])
PY
		)" || {
			rm -f "$VS_CHANNEL_TMP"
			die "could not extract Microsoft.VisualStudio.Manifests.VisualStudio payload URL from live VS channel"
		}
		rm -f "$VS_CHANNEL_TMP"

		log "fetching live VisualStudio.vsman and verifying CRT/SDK payload digests"
		if ! curl --fail --location --silent --show-error --retry 3 --retry-delay 2 --output "$XWIN_VSMAN_TMP" "$LIVE_XWIN_MANIFEST_URL"; then
			rm -f "$XWIN_VSMAN_TMP"
			die "failed to fetch VisualStudio.vsman from live VS channel"
		fi
		if ! verify_xwin_manifest_and_payloads \
			"$XWIN_VSMAN_TMP" \
			"$LOCK_XWIN_CRT_VERSION" \
			"$LOCK_XWIN_SDK_VERSION" \
			"$LOCK_XWIN_PAYLOADS_SHA256"; then
			rm -f "$XWIN_VSMAN_TMP"
			die "VS manifest CRT/SDK payload digest verification failed"
		fi
		rm -f "$XWIN_VSMAN_TMP"

		log "pre-caching xwin CRT=${LOCK_XWIN_CRT_VERSION} SDK=${LOCK_XWIN_SDK_VERSION} via cargo-xwin cache xwin"
		xwin_stage="${XWIN_CACHE_DIR}.stage.$$"
		rm -rf "$xwin_stage" "$XWIN_CACHE_DIR"
		mkdir -p "$xwin_stage"
		if ! XWIN_CACHE_DIR="$xwin_stage" "$CARGO_XWIN_DIR/cargo-xwin" cache xwin; then
			rm -rf "$xwin_stage"
			die "cargo-xwin cache xwin failed"
		fi
		if ! verify_xwin_splat_tree "$xwin_stage/xwin" "$LOCK_XWIN_SPLAT_SHA256"; then
			rm -rf "$xwin_stage"
			die "xwin splat tree digest verification failed after fetch"
		fi
		: > "$xwin_stage/.panterm-ready"
		mv "$xwin_stage" "$XWIN_CACHE_DIR"
	else
		verify_xwin_splat_tree "$XWIN_CACHE_DIR/xwin" "$LOCK_XWIN_SPLAT_SHA256"
	fi

	# Preserve upstream's --cfg windows_slim_errors while enabling static CRT (+crt-static)
	# so panterm.exe does not depend on MSVCP140.dll / VCRUNTIME140.dll.
	export CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_RUSTFLAGS="--cfg windows_slim_errors -C target-feature=+crt-static"

	log "building $TARGET (Rust $RUST_CHANNEL, XWIN=$XWIN_VERSION CRT=$XWIN_CRT_VERSION SDK=$XWIN_SDK_VERSION)"
	BUILD_START="$(date +%s)"
	(
		cd "$SRC_DIR"
		"$CARGO_XWIN_DIR/cargo-xwin" build --release -p rioterm --features wgpu --locked --target "$TARGET"
	)
	BUILD_END="$(date +%s)"
	log "cargo-xwin build completed in $((BUILD_END - BUILD_START))s"

	EXE="$CARGO_TARGET_DIR/$TARGET/release/panterm.exe"
	[[ -f "$EXE" ]] || die "expected binary missing: $EXE"

	# Verify PE icon + VERSIONINFO resources and check identity strings.
	log "verifying Windows PE resources (ICON, GROUP_ICON, VERSIONINFO)"
	python3 - "$LLVM_DIR/bin/llvm-readobj" "$EXE" "$PANTERM_WINDOW_TITLE" "$PANTERM_VERSION" "$PANTERM_COMPANY_NAME" <<'PY'
import re, struct, subprocess, sys

readobj, exe_path, product, version, company = sys.argv[1:6]
dump = subprocess.check_output([readobj, "--coff-resources", exe_path], text=True)

def count_type(type_name: str) -> int:
    m = re.search(
        rf"Type:\s+{re.escape(type_name)}\b.*?Number of String Entries:\s+(\d+)\s+Number of ID Entries:\s+(\d+)",
        dump,
        re.S,
    )
    return (int(m.group(1)) + int(m.group(2))) if m else 0

icons = count_type("ICON")
group_icons = count_type("GROUP_ICON")
versions = count_type("VERSIONINFO")
if icons != 8 or group_icons != 1 or versions != 1:
    sys.exit(
        f"PE resource check failed: expected ICON=8 GROUP_ICON=1 VERSIONINFO=1, "
        f"got ICON={icons} GROUP_ICON={group_icons} VERSIONINFO={versions}"
    )

# Locate the .rsrc section in the PE file and inspect UTF-16LE strings inside it.
data = open(exe_path, "rb").read()
pe_off = struct.unpack_from("<I", data, 0x3C)[0]
num_sec = struct.unpack_from("<H", data, pe_off + 6)[0]
opt_size = struct.unpack_from("<H", data, pe_off + 20)[0]
sec_off = pe_off + 24 + opt_size
rsrc = b""
for i in range(num_sec):
    off = sec_off + i * 40
    name = data[off:off + 8].rstrip(b"\x00")
    raw_size, raw_ptr = struct.unpack_from("<II", data, off + 16)
    if name == b".rsrc":
        rsrc = data[raw_ptr:raw_ptr + raw_size]
        break
if not rsrc:
    sys.exit("PE .rsrc section not found")

# Extract all UTF-16LE ASCII runs of length >= 3 from .rsrc for VERSIONINFO audit.
u16_strings = [m.group(0).decode("utf-16le") for m in re.finditer(rb"(?:[\x20-\x7e]\x00){3,}", rsrc)]
for expected in (product, version, company, "panterm.exe"):
    if not any(expected in s for s in u16_strings):
        sys.exit(f"PE VERSIONINFO missing expected string {expected!r}; found: {u16_strings}")
rio_hits = [s for s in u16_strings if re.search(r"rio", s, re.I)]
if rio_hits:
    sys.exit(f"PE VERSIONINFO contains forbidden 'rio' string(s): {rio_hits}")
panterm_hits = [s for s in u16_strings if "PanTerm" in s]
if panterm_hits:
    sys.exit(f"PE VERSIONINFO contains forbidden 'PanTerm' string(s): {panterm_hits}")
if "ProductName" not in u16_strings or u16_strings[u16_strings.index("ProductName") + 1] != product:
    sys.exit(f"PE VERSIONINFO ProductName mismatch (expected {product!r}): {u16_strings}")
print(f"PE resources OK: ICON={icons} GROUP_ICON={group_icons} VERSIONINFO={versions}, strings verified")
PY

	# Verify static CRT: no MSVCP*, VCRUNTIME*, or CONCRT* DLL imports.
	log "verifying static CRT (no MSVCP*/VCRUNTIME*/CONCRT* imports)"
	python3 - "$LLVM_DIR/bin/llvm-readobj" "$EXE" <<'PY'
import re, subprocess, sys

dump = subprocess.check_output([sys.argv[1], "--coff-imports", sys.argv[2]], text=True)
dlls = sorted(set(re.findall(r"^\s*Name:\s*(\S+)\s*$", dump, re.M)))
if not dlls:
    sys.exit("failed to parse any PE DLL imports")
forbidden = [d for d in dlls if re.match(r"^(MSVCP|VCRUNTIME|CONCRT)", d, re.I)]
if forbidden:
    sys.exit(f"static CRT check failed: forbidden MSVC runtime DLL import(s): {forbidden}")
print(f"PE imports OK ({len(dlls)} DLLs, zero MSVCP/VCRUNTIME/CONCRT): {', '.join(dlls)}")
PY

	# Assemble verified Windows artifact directory (never includes .pdb).
	rm -rf "$ARTIFACT_DIR"
	mkdir -p "$ARTIFACT_DIR/x64"
	cp "$EXE" "$ARTIFACT_DIR/panterm.exe"
	unzip -p "$CONPTY_NUPKG" "$CONPTY_DLL_MEMBER" > "$ARTIFACT_DIR/conpty.dll"
	verify_sha256 "$ARTIFACT_DIR/conpty.dll" "$CONPTY_DLL_SHA256"
	unzip -p "$CONPTY_NUPKG" "$OPENCONSOLE_X64_MEMBER" > "$ARTIFACT_DIR/x64/OpenConsole.exe"
	verify_sha256 "$ARTIFACT_DIR/x64/OpenConsole.exe" "$OPENCONSOLE_X64_SHA256"
	cp "$SRC_DIR/LICENSE" "$ARTIFACT_DIR/LICENSE"
	cp "$SRC_DIR/misc/windows/conhost/LICENSE" "$ARTIFACT_DIR/LICENSE-ConPTY.txt"
	cp "$SCRIPT_DIR/brand/fonts/LICENSE-JetBrainsMono.txt" "$ARTIFACT_DIR/LICENSE-JetBrainsMono.txt"
	cp "$SCRIPT_DIR/brand/fonts/LICENSE-DejaVu.txt" "$ARTIFACT_DIR/LICENSE-DejaVu.txt"
	cp "$SCRIPT_DIR/brand/fonts/LICENSE-NerdFonts.txt" "$ARTIFACT_DIR/LICENSE-NerdFonts.txt"
	cp "$SCRIPT_DIR/brand/fonts/NOTICE-NerdFonts-Components.txt" "$ARTIFACT_DIR/NOTICE-NerdFonts-Components.txt"

	check_no_rio_filenames "$ARTIFACT_DIR"
	if find "$ARTIFACT_DIR" -name '*.pdb' | grep -q .; then
		die "unexpected .pdb file inside artifact $ARTIFACT_DIR"
	fi

	log "Windows artifact ready: $ARTIFACT_DIR"
	sha256sum "$ARTIFACT_DIR/panterm.exe" "$ARTIFACT_DIR/conpty.dll" "$ARTIFACT_DIR/x64/OpenConsole.exe"
else
	# x86_64-unknown-linux-gnu build targeting the declared glibc floor via cargo-zigbuild + zig
	for cmd in objdump readelf; do
		command -v "$cmd" >/dev/null 2>&1 || die "required Linux ELF inspection tool not found on PATH: $cmd"
	done

	GLSLANG_ARCHIVE="$DL_DIR/glslang-${GLSLANG_VERSION}-${GLSLANG_SHA256}-linux-x86_64-release.tar.gz"
	GLSLANG_DIR="$TOOLS_DIR/glslang-${GLSLANG_VERSION}-${GLSLANG_SHA256}"
	fetch_verified "$GLSLANG_URL" "$GLSLANG_ARCHIVE" "$GLSLANG_SHA256"
	if [[ ! -f "$GLSLANG_DIR/.panterm-ready" || ! -x "$GLSLANG_DIR/bin/glslangValidator" ]]; then
		log "extracting pinned glslang ${GLSLANG_VERSION} (GLSL -> SPIR-V shader compiler)"
		stage="${GLSLANG_DIR}.stage.$$"
		rm -rf "$stage" "$GLSLANG_DIR"
		mkdir -p "$stage"
		tar -xzf "$GLSLANG_ARCHIVE" -C "$stage" bin/glslang bin/glslangValidator
		: > "$stage/.panterm-ready"
		mv "$stage" "$GLSLANG_DIR"
	fi

	ZIGBUILD_ARCHIVE="$DL_DIR/cargo-zigbuild-${CARGO_ZIGBUILD_VERSION}-${CARGO_ZIGBUILD_SHA256}-x86_64-unknown-linux-musl.tar.xz"
	ZIGBUILD_DIR="$TOOLS_DIR/cargo-zigbuild-${CARGO_ZIGBUILD_VERSION}-${CARGO_ZIGBUILD_SHA256}"
	fetch_verified "$CARGO_ZIGBUILD_URL" "$ZIGBUILD_ARCHIVE" "$CARGO_ZIGBUILD_SHA256"
	if [[ ! -f "$ZIGBUILD_DIR/.panterm-ready" || ! -x "$ZIGBUILD_DIR/cargo-zigbuild" ]]; then
		log "extracting pinned cargo-zigbuild ${CARGO_ZIGBUILD_VERSION}"
		stage="${ZIGBUILD_DIR}.stage.$$"
		rm -rf "$stage" "$ZIGBUILD_DIR"
		mkdir -p "$stage"
		tar -xJf "$ZIGBUILD_ARCHIVE" -C "$stage" --strip-components=1
		chmod +x "$stage/cargo-zigbuild"
		: > "$stage/.panterm-ready"
		mv "$stage" "$ZIGBUILD_DIR"
	fi

	ZIG_ARCHIVE="$DL_DIR/zig-x86_64-linux-${ZIG_VERSION}-${ZIG_SHA256}.tar.xz"
	ZIG_DIR="$TOOLS_DIR/zig-${ZIG_VERSION}-${ZIG_SHA256}"
	fetch_verified "$ZIG_URL" "$ZIG_ARCHIVE" "$ZIG_SHA256"
	if [[ ! -f "$ZIG_DIR/.panterm-ready" || ! -x "$ZIG_DIR/zig" ]]; then
		log "extracting pinned zig ${ZIG_VERSION} (glibc ${LINUX_GLIBC_FLOOR} sysroot + static libc++)"
		stage="${ZIG_DIR}.stage.$$"
		rm -rf "$stage" "$ZIG_DIR"
		mkdir -p "$stage"
		tar -xJf "$ZIG_ARCHIVE" -C "$stage" --strip-components=1
		: > "$stage/.panterm-ready"
		mv "$stage" "$ZIG_DIR"
	fi

	ZIG_CACHE_ROOT="$WORK_DIR/zig-cache/${ZIG_VERSION}-${ZIG_SHA256}"
	export ZIG_GLOBAL_CACHE_DIR="$ZIG_CACHE_ROOT/global"
	export ZIG_LOCAL_CACHE_DIR="$ZIG_CACHE_ROOT/local"
	export CARGO_ZIGBUILD_CACHE_DIR="$ZIG_CACHE_ROOT/cargo-zigbuild-${CARGO_ZIGBUILD_VERSION}-${CARGO_ZIGBUILD_SHA256}"
	mkdir -p "$ZIG_GLOBAL_CACHE_DIR" "$ZIG_LOCAL_CACHE_DIR" "$CARGO_ZIGBUILD_CACHE_DIR"

	export PATH="$ZIGBUILD_DIR:$ZIG_DIR:$TOOLCHAIN_BIN:$PATH"
	export CARGO="$TOOLCHAIN_BIN/cargo"
	export RUSTC="$TOOLCHAIN_BIN/rustc"
	export RUSTUP_TOOLCHAIN="$RUST_CHANNEL"
	export GLSLANG_VALIDATOR="$GLSLANG_DIR/bin/glslangValidator"
	# cargo-zigbuild's wrapper prepends -g and upstream's [profile.release] enables
	# debug = "full", causing Zig 0.17.1 (Clang 21) to spike to ~17.4 GiB RSS on
	# glslang/SPIRV/doc.cpp and OOM-kill 16 GiB CI runners even though panterm is
	# stripped (strip = "symbols"). -g0 drops DWARF only on C/C++ objects (~489 MiB).
	export CFLAGS_x86_64_unknown_linux_gnu="${CFLAGS_x86_64_unknown_linux_gnu:+$CFLAGS_x86_64_unknown_linux_gnu }-g0"
	export CXXFLAGS_x86_64_unknown_linux_gnu="${CXXFLAGS_x86_64_unknown_linux_gnu:+$CXXFLAGS_x86_64_unknown_linux_gnu }-g0"

	ZIG_TARGET="${TARGET}.${LINUX_GLIBC_FLOOR}"
	log "building ${ZIG_TARGET} (Rust ${RUST_CHANNEL}, cargo-zigbuild ${CARGO_ZIGBUILD_VERSION}, zig ${ZIG_VERSION})"
	BUILD_START="$(date +%s)"
	(
		cd "$SRC_DIR"
		"$ZIGBUILD_DIR/cargo-zigbuild" build --release -p rioterm --features wgpu --locked --target "$ZIG_TARGET"
	)
	BUILD_END="$(date +%s)"
	log "cargo-zigbuild build completed in $((BUILD_END - BUILD_START))s"

	BIN="$CARGO_TARGET_DIR/$TARGET/release/panterm"
	[[ -f "$BIN" ]] || die "expected binary missing: $BIN"

	# Enforce declared glibc floor and static C++ runtime (no GLIBCXX_*/CXXABI_*/libstdc++.so).
	log "verifying Linux ELF symbol floor (GLIBC <= ${LINUX_GLIBC_FLOOR}, zero GLIBCXX/CXXABI)"
	python3 - "$BIN" "$LINUX_GLIBC_FLOOR" <<'PY'
import re, subprocess, sys

bin_path, floor_str = sys.argv[1:3]
floor = tuple(int(x) for x in floor_str.split("."))

def parse_ver(v: str) -> tuple[int, ...]:
    return tuple(int(x) for x in v.split("."))

dynsym = subprocess.check_output(["objdump", "-T", bin_path], text=True)
verinfo = subprocess.check_output(["readelf", "-V", bin_path], text=True)
dyn = subprocess.check_output(["readelf", "-d", bin_path], text=True)

glibc_vers = sorted(
    set(re.findall(r"GLIBC_([0-9]+(?:\.[0-9]+)+)", dynsym + "\n" + verinfo)),
    key=parse_ver,
)
if not glibc_vers:
    sys.exit("failed to parse any GLIBC_ version entries from binary")

above = [v for v in glibc_vers if parse_ver(v) > floor]
if above:
    offending = [
        line.strip()
        for line in dynsym.splitlines()
        if any(f"GLIBC_{v}" in line for v in above)
    ]
    sys.exit(
        f"glibc floor check failed: found GLIBC versions above {floor_str}: {above}\n"
        + "\n".join(offending[:30])
    )

cxx_vers = sorted(set(re.findall(r"(?:GLIBCXX|CXXABI)_[0-9.]+", dynsym + "\n" + verinfo)))
needed = re.findall(r"\(NEEDED\)\s+Shared library:\s+\[([^\]]+)\]", dyn)
if cxx_vers or any("libstdc++" in lib for lib in needed):
    sys.exit(
        f"static C++ runtime check failed: found GLIBCXX/CXXABI={cxx_vers} or libstdc++ in DT_NEEDED={needed}"
    )

print(f"Linux ELF floor OK: max GLIBC_{glibc_vers[-1]} (floor {floor_str}), zero GLIBCXX/CXXABI, DT_NEEDED={needed}")
PY

	rm -rf "$ARTIFACT_DIR"
	mkdir -p "$ARTIFACT_DIR"
	cp "$BIN" "$ARTIFACT_DIR/panterm"
	chmod +x "$ARTIFACT_DIR/panterm"
	cp "$SRC_DIR/LICENSE" "$ARTIFACT_DIR/LICENSE"
	cp "$SCRIPT_DIR/brand/fonts/LICENSE-JetBrainsMono.txt" "$ARTIFACT_DIR/LICENSE-JetBrainsMono.txt"
	cp "$SCRIPT_DIR/brand/fonts/LICENSE-DejaVu.txt" "$ARTIFACT_DIR/LICENSE-DejaVu.txt"
	cp "$SCRIPT_DIR/brand/fonts/LICENSE-NerdFonts.txt" "$ARTIFACT_DIR/LICENSE-NerdFonts.txt"
	cp "$SCRIPT_DIR/brand/fonts/NOTICE-NerdFonts-Components.txt" "$ARTIFACT_DIR/NOTICE-NerdFonts-Components.txt"

	check_no_rio_filenames "$ARTIFACT_DIR"

	if command -v ldd >/dev/null 2>&1; then
		log "Linux shared library dependencies (ldd):"
		ldd "$ARTIFACT_DIR/panterm" | sed 's/^/  /'
	fi

	log "Linux artifact ready: $ARTIFACT_DIR"
	sha256sum "$ARTIFACT_DIR/panterm"
fi
