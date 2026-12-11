#!/bin/sh
# SPDX-License-Identifier: LicenseRef-PanCode-1.0
# SPDX-FileCopyrightText: 2026 Anthony Kougkas
# PanCode installer: one verified archive holding PanCode and the Node.js it
# runs on, unpacked in your home directory, with no root and no system Node.
#
#   curl -fsSL https://pancode.dev/install.sh | sh
#   curl -fsSL https://pancode.dev/install.sh | sh -s -- --version 0.9.0
#
# What it does, in order:
#   1. Detects OS, CPU and C library (glibc version or musl) and picks the
#      bundle built for them.
#   2. Reads the channel's version from pancode.dev and that release's
#      SHA256SUMS from GitHub, downloads the bundle and verifies its SHA-256.
#      A mismatch stops the install.
#   3. Unpacks the bundle into a versioned directory under the install root.
#      Nothing is fetched from a package registry: the bundle carries the
#      dependency tree the release was tested with.
#   4. Writes a small launcher (default ~/.local/bin/pancode) that runs the
#      new version, replacing it atomically and keeping the previous version
#      for --rollback.
#
# Interactive installs append the launcher dir to your shell startup file by
# default (use --no-modify-path or PANCODE_MODIFY_PATH=0 to skip);
# non-interactive installs keep startup files unchanged unless --modify-path.
# Proxies are honored through https_proxy/http_proxy (curl and wget both read them).
#
# The whole body lives in functions and main is called on the last line, so a
# truncated download parses as an incomplete script and runs nothing.
set -eu
# A background run whose parent session died writes into a closed pipe. With
# SIGPIPE ignored that write fails with EPIPE, set -e exits, and the EXIT trap
# still removes the lock and staging; the default SIGPIPE would kill the shell
# before its trap runs (#436).
trap '' PIPE

NPM_PACKAGE="@panstudio/pancode"
# Mirrors package.json engines.node, for the advice printed where no bundle fits.
NODE_MIN="22.19.0"
RELEASE_BASE="https://github.com/PanStudio/pancode/releases/download"
CHANNEL_BASE="https://pancode.dev/channel"
LAUNCHER_MARK="# pancode-installer launcher"
MANIFEST_KIND="pancode-installer"
FAILED_CANDIDATE_MARK=".pancode-refused-candidate"
BUNDLE_DIGEST_MARK=".pancode-bundle-sha256"
# A bundle is about 85 MB and unpacks to about 330 MB. Refuse early rather
# than die half way through on a quota.
MIN_FREE_KB=500000

usage() {
	cat <<'USAGE'
Usage: install.sh [options]

Install PanCode with the Node.js it runs on. No root, no system Node.

Options:
  --version <spec>      PanCode version: an exact version such as 0.9.0, or
                        latest or beta. Default: the --channel. An exact
                        version pins the install. Env: PANCODE_VERSION
  --channel <name>      latest (default) or beta. Env: PANCODE_CHANNEL
  --leave-prerelease    With the latest channel, move from an active pre-release
                        to stable even when stable is older. Without it, a
                        channel older than the active version is refused.
  --bundle <file>       Install a downloaded bundle (pancode-<version>-<target>.tar.gz)
                        instead of fetching one; for hosts without network
                        access. Pins the install and makes no network call:
                        SDK components configured connections need are not
                        restored (--include-claude-sdk is refused), and any
                        sibling desktop component archive
                        verified by SHA256SUMS or a .sha256 file beside the
                        bundle is installed automatically. Env: PANCODE_BUNDLE
  --install-dir <dir>   Install root. Env: PANCODE_INSTALL_DIR
                        Default: $XDG_DATA_HOME/pancode-install on Linux
                        (~/.local/share/pancode-install), ~/Library/Application
                        Support/pancode/install on macOS, or
                        $PANCODE_HOME/install when PANCODE_HOME is set.
  --bin-dir <dir>       Where the pancode launcher goes. Default ~/.local/bin.
                        Env: PANCODE_BIN_DIR
  --include-claude-sdk  Provision the separate Claude Agent SDK component.
                        Default: skip it unless a configured connection uses it;
                        interactive Claude setup asks before provisioning.
  --no-modify-path      Keep shell startup files unchanged.
                        Env: PANCODE_MODIFY_PATH=0
  --modify-path         Append a PATH line for the bin dir to your shell's
                        startup file (default on interactive installs; opt-in
                        on non-interactive installs). Env: PANCODE_MODIFY_PATH=1
  --no-auto-update      Disable background updates. Env: PANCODE_AUTO_UPDATE=0
  --auto-update         Enable background updates (unpinned installs only).
  --rollback            Point the launcher back at the previous installed version.
  --no-post-install     Skip `pancode upgrade --post-install` after installing.
  --gui                 Set up the background service and the PanCode launcher
                        (macOS: ~/Applications/PanCode.app; Linux: app launcher,
                        plus Windows Start Menu under WSL). Env:
                        PANCODE_INSTALL_GUI=1
  --no-gui              Skip launcher setup. Default: set up on an interactive
                        desktop session, skip otherwise. Env: PANCODE_INSTALL_GUI=0
  --yes, -y             Accept defaults without prompting; print next steps only.
  --force               Replace a pancode launcher this installer did not write.
  --dry-run             Print the plan; download and change nothing.
  -h, --help            Show this help.

Environment:
  PANCODE_RELEASE_MIRROR  Base URL (https:// or file://) of a mirror laid out as
                          <base>/channel/<latest|beta> and
                          <base>/v<version>/<release asset>
  PANCODE_TARGET          Force a bundle: linux-x64, linux-arm64,
                          linux-x64-glibc-217, linux-x64-musl, linux-arm64-musl,
                          darwin-x64, darwin-arm64

Remove everything later with:
  pancode uninstall
USAGE
}

log() { printf '[install] %s\n' "$*"; }
ok() { printf '[install] ok: %s\n' "$*"; }
warn() { printf '[install] warning: %s\n' "$*" >&2; }
fail() {
	printf '[install] error: %s\n' "$*" >&2
	exit 1
}
have() { command -v "$1" >/dev/null 2>&1; }

expand_tilde() {
	case "$1" in
		"~") printf '%s\n' "$HOME" ;;
		"~/"*) printf '%s/%s\n' "$HOME" "${1#"~/"}" ;;
		*) printf '%s\n' "$1" ;;
	esac
}

# Absolute path without requiring it to exist.
absolute_path() {
	case "$1" in
		/*) printf '%s\n' "$1" ;;
		*) printf '%s/%s\n' "$PWD" "$1" ;;
	esac
}

# Paths are written into a JSON manifest and a shell launcher without an
# escaping layer, so the characters that would need one are refused instead.
check_plain_path() {
	case "$2" in
		*'"'* | *'\'* | *'$'* | *'`'*) fail "$1 contains a quote, backslash, \$ or backtick, which this installer does not support: $2" ;;
	esac
	case "$2" in
		*"
"*) fail "$1 contains a newline: $2" ;;
	esac
}

# Succeeds when dotted numeric version $1 >= $2.
version_ge() {
	awk -v a="$1" -v b="$2" 'BEGIN {
		na = split(a, x, "."); nb = split(b, y, ".")
		for (i = 1; i <= 3; i++) {
			p = (i <= na) ? x[i] + 0 : 0; q = (i <= nb) ? y[i] + 0 : 0
			if (p > q) exit 0
			if (p < q) exit 1
		}
		exit 0
	}'
}

single_line() {
	[ "$(printf '%s\n' "$1" | wc -l | tr -d ' ')" = 1 ]
}

# Exact semver, or a channel name. Everything else is refused before it can
# become part of a download URL or a directory name.
validate_version() {
	spec="$1"
	case "$spec" in
		v[0-9]*) spec="${spec#v}" ;;
	esac
	if single_line "$spec" && printf '%s\n' "$spec" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$'; then
		printf '%s\n' "$spec"
		return 0
	fi
	case "$spec" in
		latest | beta)
			printf '%s\n' "$spec"
			return 0
			;;
	esac
	fail "invalid --version '$1'; use an exact version such as 0.9.0, or latest or beta"
}

refuse_sudo() {
	# Under sudo, $HOME is root's or a root-owned copy of yours, and the launcher
	# would land where your own shell never looks.
	if [ "$(id -u 2>/dev/null || echo 1)" = 0 ] && [ -n "${SUDO_USER:-}" ] && [ "$SUDO_USER" != root ] &&
		[ -z "${PANCODE_INSTALL_ALLOW_SUDO:-}" ]; then
		fail "do not run this installer with sudo; it installs into your home directory. Rerun the same command without sudo, or set PANCODE_INSTALL_ALLOW_SUDO=1 to install for root on purpose."
	fi
}

pick_downloader() {
	if have curl; then
		downloader=curl
	elif have wget; then
		downloader=wget
	else
		fail "neither curl nor wget was found; install one, or fetch a bundle by hand and pass --bundle"
	fi
}

# download <url> <file>. file:// URLs are copied, so an airgapped mirror on a
# shared filesystem needs no web server. The downloader's complaint goes to
# $work/download.err, which download_failure reads.
download() {
	: >"$work/download.err"
	case "$1" in
		file://*)
			[ -e "${1#file://}" ] || {
				echo "not found" >"$work/download.err"
				return 1
			}
			cp -- "${1#file://}" "$2" 2>"$work/download.err"
			return
			;;
	esac
	if [ "$downloader" = curl ]; then
		case "$1" in
			https://*) curl -fsSL --proto '=https' --retry 3 --connect-timeout 20 -o "$2" "$1" 2>"$work/download.err" ;;
			*) curl -fsSL --retry 3 --connect-timeout 20 -o "$2" "$1" 2>"$work/download.err" ;;
		esac
	else
		wget -nv --tries=3 --timeout=20 -O "$2" "$1" 2>"$work/download.err"
	fi
}

# Why the last download failed: "not found" when the server or mirror has no
# such file (HTTP 404), else the downloader's last line of complaint.
download_failure() {
	if grep -Eq 'returned error: 404|ERROR 404|^not found$' "$work/download.err" 2>/dev/null; then
		echo "not found"
	else
		sed '/^[[:space:]]*$/d' "$work/download.err" 2>/dev/null | tail -n 1 | sed 's/^curl: ([0-9]*) //'
	fi
}

sha256_of() {
	if have sha256sum; then
		sha256sum "$1" | awk '{print $1}'
	elif have shasum; then
		shasum -a 256 "$1" | awk '{print $1}'
	elif have openssl; then
		openssl dgst -sha256 "$1" | awk '{print $NF}'
	else
		fail "no SHA-256 tool found (sha256sum, shasum or openssl); one is needed to verify downloads"
	fi
}

detect_platform() {
	case "$(uname -s 2>/dev/null || echo unknown)" in
		Linux) os=linux ;;
		Darwin) os=darwin ;;
		MINGW* | MSYS* | CYGWIN*) fail "this installer targets Linux and macOS; on Windows, run in PowerShell: irm https://pancode.dev/install.ps1 | iex" ;;
		*) fail "unsupported operating system: $(uname -s 2>/dev/null || echo unknown). Supported: Linux and macOS." ;;
	esac
	case "$(uname -m 2>/dev/null || echo unknown)" in
		x86_64 | amd64) arch=x64 ;;
		aarch64 | arm64) arch=arm64 ;;
		*) fail "unsupported CPU: $(uname -m). Supported: x86_64 and arm64. Install Node $NODE_MIN or newer yourself (conda-forge builds more CPUs), then: npm install -g $NPM_PACKAGE" ;;
	esac
	# An x64 shell under Rosetta on Apple silicon should still get native Node.
	if [ "$os" = darwin ] && [ "$arch" = x64 ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || echo 0)" = 1 ]; then
		arch=arm64
	fi
	libc=""
	glibc=""
	[ "$os" = linux ] || return 0
	# Ask glibc first: only glibc answers GNU_LIBC_VERSION, while a glibc host
	# can also carry the musl loader (Debian's musl package installs
	# /lib/ld-musl-*.so.1) and must still get a glibc Node.
	glibc="$(getconf GNU_LIBC_VERSION 2>/dev/null | awk '{print $2}')" || glibc=""
	if [ -n "$glibc" ]; then
		libc=glibc
		return 0
	fi
	if ls /lib/ld-musl-*.so.1 >/dev/null 2>&1 || (ldd --version 2>&1 | grep -qi musl); then
		libc=musl
		return 0
	fi
	libc=glibc
	glibc="$(ldd --version 2>&1 | head -n 1 | grep -Eo '[0-9]+\.[0-9]+' | tail -n 1)" || glibc=""
	[ -n "$glibc" ] || fail "could not determine the glibc version (getconf GNU_LIBC_VERSION and ldd --version both failed); set PANCODE_TARGET to pick a bundle"
}

# Sets target, the bundle built for this OS, CPU and C library.
select_target() {
	if [ -n "${PANCODE_TARGET:-}" ]; then
		target="$PANCODE_TARGET"
	elif [ "$os" = darwin ]; then
		target="darwin-$arch"
	elif [ "$libc" = musl ]; then
		target="linux-$arch-musl"
	elif version_ge "$glibc" 2.28; then
		target="linux-$arch"
	elif [ "$arch" = x64 ] && version_ge "$glibc" 2.17; then
		target="linux-x64-glibc-217"
	elif [ "$arch" = arm64 ]; then
		fail "glibc $glibc is older than 2.28, which arm64 Node.js builds need, and no older-glibc arm64 bundle exists. Use conda-forge nodejs (conda create -n node -c conda-forge 'nodejs>=22'), then run npm install -g $NPM_PACKAGE with that Node."
	else
		fail "glibc $glibc is older than 2.17, the oldest any Node.js 22+ build supports"
	fi
	case "$target" in
		linux-x64 | linux-arm64 | linux-x64-glibc-217 | linux-x64-musl | linux-arm64-musl | darwin-x64 | darwin-arm64) ;;
		*) fail "unknown bundle target '$target'; see --help for PANCODE_TARGET values" ;;
	esac
}

# The version a channel names: one line at <channel base>/<channel>.
resolve_channel() {
	download "$channel_base/$1" "$work/channel" || {
		why="$(download_failure)"
		fail "could not read $channel_base/$1${why:+ ($why)}; check the network or proxy (https_proxy), pass --version <exact version>, or set PANCODE_RELEASE_MIRROR"
	}
	resolved="$(head -n 1 "$work/channel" | tr -d ' \r')"
	printf '%s\n' "$resolved" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$' || fail "$channel_base/$1 does not name a version"
	printf '%s\n' "$resolved"
}

# Refuses a channel that resolved to a version older than the active one, using
# the active install's own Node and npm's SemVer. Only an explicit request
# (`pancode upgrade --channel latest` passes --leave-prerelease) moves down; a
# recorded channel never does.
guard_downgrade() {
	current_prefix="$(manifest_field current)"
	[ -n "$current_prefix" ] || return 0
	active_node="$(manifest_field node)"
	active_version="$("$active_node" -e 'process.stdout.write(require(process.argv[1]).version)' "$current_prefix/lib/node_modules/pancode/package.json" 2>/dev/null)" || return 0
	downgrade="$("$active_node" -e 'const s=require(process.argv[1]),r=process.argv[2],a=process.argv[3];process.stdout.write(s.valid(a)&&s.lt(r,a)?(s.prerelease(a)&&!s.prerelease(r)?"prerelease":"older"):"")' "$current_prefix/lib/node_modules/npm/node_modules/semver" "$1" "$active_version" 2>/dev/null)" || return 0
	case "$downgrade:$version" in
		prerelease:latest)
			[ "$leave_prerelease" = 1 ] || fail "the $channel channel resolved to $1, older than the active $active_version; the installation was left unchanged. To leave the pre-release for stable $1, pass --leave-prerelease; to return to the previous install, use --rollback."
			log "leaving the pre-release $active_version for stable $1"
			;;
		prerelease:* | older:*)
			fail "the $channel channel resolved to $1, older than the active $active_version; the installation was left unchanged. To install $1, pass --version $1; to return to the previous install, use --rollback."
			;;
	esac
}

# Downloads the release's bundle for this target into $work and verifies it
# against the release's SHA256SUMS. Sets bundle_file.
fetch_bundle() {
	asset="pancode-$1-$target.tar.gz"
	if ! download "$release_base/v$1/SHA256SUMS" "$work/SHA256SUMS"; then
		why="$(download_failure)"
		if [ "$why" = "not found" ]; then
			# A missing release is an answer, not a network fault.
			hint=""
			[ "$version" != "$1" ] || hint="; check the version, or leave out --version to install the latest release"
			fail "PanCode $1 is not published at $release_base (it has no v$1/SHA256SUMS)$hint"
		fi
		fail "could not read $release_base/v$1/SHA256SUMS${why:+ ($why)}; check the network or proxy (https_proxy)"
	fi
	expected="$(awk -v file="$asset" '$2 == file || $2 == "*" file {print $1; exit}' "$work/SHA256SUMS")"
	[ -n "$expected" ] || fail "PanCode $1 ships no $target bundle. Install Node $NODE_MIN or newer yourself, then: npm install -g $NPM_PACKAGE@$1"
	log "downloading $asset"
	download "$release_base/v$1/$asset" "$work/$asset" || {
		why="$(download_failure)"
		fail "could not download $release_base/v$1/$asset${why:+ ($why)}"
	}
	actual="$(sha256_of "$work/$asset")"
	[ "$actual" = "$expected" ] || fail "$asset has SHA-256 $actual, but the release lists $expected; nothing was installed"
	ok "verified $asset (sha256 $expected)"
	bundle_file="$work/$asset"
}

check_node_runs() {
	if ! ran="$("$node_bin" -e 'process.stdout.write(process.versions.node)' 2>"$work/node.err")"; then
		detail="$(head -n 3 "$work/node.err")"
		hint=""
		case "$detail" in
			*GLIBC* | *libstdc* | *CXXABI*) hint=" This bundle needs a newer C or C++ runtime than this system has; on x64, PANCODE_TARGET=linux-x64-glibc-217 selects the older-glibc bundle." ;;
		esac
		if [ "$libc" = musl ]; then hint=" musl bundles need libstdc++ and libgcc (apk add libstdc++)."; fi
		fail "the bundled Node at $node_bin does not run: $detail.$hint"
	fi
	ok "Node v$ran runs ($target)"
}

free_kb() {
	df -Pk "$1" 2>/dev/null | awk 'NR == 2 {print $4}'
}

check_writable_dir() {
	probe="$2"
	while [ ! -e "$probe" ]; do
		probe="$(dirname "$probe")"
	done
	[ -d "$probe" ] || fail "$1 parent $probe is not a directory"
	[ -w "$probe" ] || fail "$probe is not writable by $(id -un 2>/dev/null || echo "this user") (a read-only home, or the wrong owner); this installer never uses sudo. Choose another location with $3."
}

manifest_field() {
	[ -f "$install_root/install.json" ] || return 0
	sed -n "s/^[[:space:]]*\"$1\": *\"\\([^\"]*\\)\".*/\\1/p" "$install_root/install.json" | head -n 1
}

launcher_is_ours() {
	[ -f "$launcher" ] && [ ! -L "$launcher" ] && grep -q "^$LAUNCHER_MARK" "$launcher" 2>/dev/null
}

check_existing_launcher() {
	[ -e "$launcher" ] || [ -L "$launcher" ] || return 0
	launcher_is_ours && return 0
	if [ -L "$launcher" ]; then
		link_target="$(readlink "$launcher")"
		case "$link_target" in
			/*) checkout_entry="$link_target" ;;
			*) checkout_entry="$bin_dir/$link_target" ;;
		esac
		case "$checkout_entry" in
			*/dist/cli/index.js)
				checkout_root="${checkout_entry%/dist/cli/index.js}"
				if [ -e "$checkout_root/.git" ] && [ -f "$checkout_root/src/cli/index.ts" ]; then
					[ "$force" = 1 ] || fail "source checkout detected at $checkout_root. Keep using that checkout: cd \"$checkout_root\" && pnpm run install:local. Switch this launcher to the managed release: rerun this installer with --force (the checkout is kept). Choose --bin-dir for a separate launcher."
				fi
				;;
		esac
		case "$link_target" in
			*lib/node_modules/"$NPM_PACKAGE"/*)
				warn "replacing $launcher, a link into an npm install of PanCode ($link_target)"
				npm_prefix="${checkout_entry%/lib/node_modules/"$NPM_PACKAGE"/*}"
				npm_prefix="$(cd "$npm_prefix" 2>/dev/null && pwd -P || printf '%s' "$npm_prefix")"
				warn "that npm copy stays on disk; remove it with the npm that installed it: npm uninstall -g --prefix \"$npm_prefix\" $NPM_PACKAGE"
				return 0
				;;
		esac
		[ "$force" = 1 ] || fail "refusing to replace $launcher; it points to $link_target (a source-checkout launcher, perhaps). Rerun with --force to replace it, or choose another --bin-dir."
		warn "replacing pancode symlink that points outside this install: $launcher -> $link_target"
		return 0
	fi
	[ "$force" = 1 ] || fail "refusing to overwrite $launcher, which this installer did not write; move it aside, choose another --bin-dir, or rerun with --force"
	warn "replacing $launcher (--force)"
}

is_interactive() {
	[ -z "${CI:-}" ] && [ "${PANCODE_BACKGROUND_UPDATE:-}" != 1 ] && [ "${PANCODE_UPGRADE_PARENT:-}" != 1 ] &&
		[ -t 1 ] && { : </dev/tty; } 2>/dev/null
}

is_desktop_session() {
	is_interactive && [ -z "${SSH_CONNECTION:-}${SSH_TTY:-}${SSH_CLIENT:-}" ] || return 1
	case "$(uname -s 2>/dev/null || echo unknown)" in
		Darwin) return 0 ;;
		Linux) [ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}${WSL_DISTRO_NAME:-}${WSL_INTEROP:-}" ] ;;
		*) return 1 ;;
	esac
}

app_location() {
	if [ "$gui_windows" = 1 ]; then
		printf '%s\n' "the Windows Start Menu (PanCode) or your app launcher"
	elif [ "$(uname -s 2>/dev/null || echo unknown)" = Darwin ]; then
		printf '%s\n' "Finder > Applications > PanCode (~/Applications/PanCode.app)"
	else
		printf '%s\n' "your app launcher (PanCode)"
	fi
}

should_modify_path() {
	[ "$modify_path" = 1 ] || { [ "$modify_path" = auto ] && is_interactive; }
}

path_contains_dir() {
	case ":${PATH:-}:" in
		*":$1:"* | *":$1/:"*) return 0 ;;
	esac
	return 1
}

shell_rc_file() {
	case "$(basename "${SHELL:-sh}")" in
		zsh)
			case "${ZDOTDIR:-}" in
				/*) printf '%s/.zshrc\n' "${ZDOTDIR%/}" ;;
				*) printf '%s/.zshrc\n' "$HOME" ;;
			esac
			;;
		bash) printf '%s\n' "$HOME/.bashrc" ;;
		fish)
			case "${XDG_CONFIG_HOME:-}" in
				/*) printf '%s/fish/config.fish\n' "${XDG_CONFIG_HOME%/}" ;;
				*) printf '%s/.config/fish/config.fish\n' "$HOME" ;;
			esac
			;;
		*) printf '%s\n' "$HOME/.profile" ;;
	esac
}

path_line() {
	case "$(basename "${SHELL:-sh}")" in
		fish) printf 'fish_add_path "%s"\n' "$bin_dir" ;;
		*) printf 'export PATH="%s:$PATH"\n' "$bin_dir" ;;
	esac
}

report_path() {
	if path_contains_dir "$bin_dir"; then
		return 0
	fi
	rc="$(shell_rc_file)"
	if should_modify_path; then
		if [ "$dry_run" = 1 ]; then
			log "would add $bin_dir to PATH in $rc (use --no-modify-path or PANCODE_MODIFY_PATH=0 to skip)"
			return 0
		fi
		if [ -f "$rc" ] && grep -q '# added by pancode install.sh' "$rc"; then
			ok "$rc already has the pancode PATH line"
		else
			mkdir -p "$(dirname "$rc")"
			printf '\n# added by pancode install.sh\n%s\n' "$(path_line)" >>"$rc"
			ok "added $bin_dir to PATH in $rc; open a new shell, or run: $(path_line)"
		fi
		return 0
	fi
	# Last lines of the install, so the command a user copies from the bottom is one that runs as printed.
	warn "$bin_dir is not on your PATH. Until it is, run: $launcher"
	printf '  To add it: %s   (and to %s to keep it, or rerun with --modify-path)\n' "$(path_line)" "$rc" >&2
}

# The block a bash or zsh startup file gets with PanTerm: a plain shell in a PanTerm pane reports its folder by
# OSC 7 at every prompt, so PanTerm lists it (Windows PanTerm cannot see into WSL) and a folder an exited PanCode
# reported does not outlive it. It does nothing outside PanTerm, and pancode uninstall removes it while unchanged.
panterm_folder_block() {
	cat <<'EOF'
# >>> pancode: window folder report >>>
if [ -n "${PANTERM_PANE:-}" ]; then
	__pancode_window_folder() { local __rc=$?; printf '\033]7;kitty-shell-cwd://%s%s\033\\' "${HOSTNAME:-${HOST:-}}" "$PWD"; return "$__rc"; }
	if [ -n "${ZSH_VERSION:-}" ]; then
		autoload -Uz add-zsh-hook && add-zsh-hook precmd __pancode_window_folder
	elif [ -n "${BASH_VERSION:-}" ]; then
		case ";${PROMPT_COMMAND:-};" in
			*";__pancode_window_folder;"*) ;;
			*) PROMPT_COMMAND="__pancode_window_folder${PROMPT_COMMAND:+;$PROMPT_COMMAND}" ;;
		esac
	fi
fi
# <<< pancode: window folder report <<<
EOF
}

# ~/.bashrc and ${ZDOTDIR:-~}/.zshrc: the login shell's, and the other one only when it already exists.
panterm_folder_rc_files() {
	case "${ZDOTDIR:-}" in
		/*) pt_zshrc="${ZDOTDIR%/}/.zshrc" ;;
		*) pt_zshrc="$HOME/.zshrc" ;;
	esac
	pt_login="$(basename "${SHELL:-sh}")"
	if [ "$pt_login" = bash ] || [ -f "$HOME/.bashrc" ]; then printf '%s\n' "$HOME/.bashrc"; fi
	if [ "$pt_login" = zsh ] || [ -f "$pt_zshrc" ]; then printf '%s\n' "$pt_zshrc"; fi
}

# Only with PanTerm on this host, and only where the PATH line may go (--no-modify-path keeps every startup file as it is).
add_panterm_folder_report() {
	[ "$panterm_changed" = 1 ] || [ "$panterm_reused" = 1 ] || return 0
	should_modify_path || return 0
	panterm_folder_rc_files | while IFS= read -r pt_rc; do
		if [ -f "$pt_rc" ] && grep -qxF '# >>> pancode: window folder report >>>' "$pt_rc"; then
			continue
		fi
		if mkdir -p "$(dirname "$pt_rc")" && { printf '\n'; panterm_folder_block; } >>"$pt_rc"; then
			ok "PanCode window panes report a shell's folder; added the prompt hook to $pt_rc"
		else
			warn "could not add the PanCode window prompt hook to $pt_rc"
		fi
	done
}

warn_about_shadowing_pancode() {
	found="$(command -v pancode 2>/dev/null || true)"
	[ -n "$found" ] || return 0
	[ "$found" = "$launcher" ] && return 0
	warn "another pancode is on your PATH at $found and shadows $launcher"
	warn "check it with: $found --version; remove it or put $bin_dir earlier on PATH, then run: hash -r"
}

# The installed binary computes the next step for this home: found keys and servers, or the route in use.
print_next_steps() {
	if ! "$node_bin" "$entry" setup --next </dev/null 2>/dev/null; then
		printf 'Run: pancode\n'
	fi
	[ "$install_gui" = 0 ] || printf 'Web view: pancode gui (or /web inside a session)\n'
}

# Sets up the background web service and PanCode's platform launcher on a desktop
# session (or whenever --gui is passed). Truthful per-platform status names where
# PanCode lives; macOS uses ~/Applications/PanCode.app.
offer_gui() {
	[ "$install_gui" != 0 ] || return 0
	gui_os="$(uname -s 2>/dev/null)"
	if [ "$gui_os" != Linux ] && [ "$gui_os" != Darwin ]; then
		# Asked for by name, it gets an answer; the default stays quiet where there is nothing to offer.
		if [ "$install_gui" = 1 ]; then warn "the background service runs on Linux, macOS and Windows only; start the web view here with: pancode gui"; fi
		return 0
	fi
	if [ "$install_gui" = ask ]; then
		is_desktop_session || return 0
	fi
	if [ "$install_gui" = ask ] && [ "${panterm_changed:-0}" != 1 ] && "$node_bin" "$entry" gui background status </dev/null >"$work/gui-status.out" 2>/dev/null &&
		gui_status_win="$("$node_bin" -e 'const fs=require("node:fs"),p=require("node:path");try{const s=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));if(s.status!=="installed")process.exit(1);if(s.desktop&&s.desktop!=="installed")process.exit(1);if(s.windows==="absent")process.exit(1);if(s.directory&&fs.existsSync(p.join(s.directory,"server.json"))){const real=x=>{try{return fs.realpathSync(x)}catch{return p.resolve(x)}};const pkg=JSON.parse(fs.readFileSync(p.join(s.directory,"server.json"),"utf8")).packageRoot;if(typeof pkg!=="string"||!real(pkg).startsWith(p.join(real(process.argv[2]),"versions")+p.sep))process.exit(1)}process.stdout.write(s.windows==="installed"?"1":"0")}catch{process.exit(1)}' "$work/gui-status.out" "$install_root")"; then
		gui_ready=1
		gui_windows="$gui_status_win"
		return 0
	fi
	# The command's report is JSON for scripts; the installer states the outcome in its own words. It never
	# passes --handover: an app another installation runs stays with it, and moving it is the person's choice.
	if "$node_bin" "$entry" gui background install --json </dev/null >"$work/gui.out" 2>"$work/gui.err"; then
		gui_ready=1
		gui_report="$("$node_bin" -e 'try{const r=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")),w=r?.windows,ws=[...new Set([r?.warning,w?.warning].filter(s=>typeof s==="string"&&s.trim()))];if(w?.status==="installed")process.stdout.write("1"+ws.join(" "));else if(w?.status==="failed")process.stdout.write("0"+["Windows desktop setup failed: "+String(w.reason||"unknown error")+"; run pancode doctor --fix",...ws].join(" "));else process.stdout.write("0"+ws.join(" "))}catch{process.stdout.write("0Could not read the desktop setup report; run pancode doctor")}' "$work/gui.out")"
		gui_windows="${gui_report%"${gui_report#?}"}"
		gui_warning="${gui_report#?}"
		ok "background service ready; PanCode is in $(app_location); web view: pancode gui (or /web inside a session)"
		[ -z "$gui_warning" ] || warn "$gui_warning"
		log "the web view uses PanCode's saved credentials; save a key that lives only in your shell with: pancode auth login <connection>"
	elif grep -q "belongs to another installation" "$work/gui.err" 2>/dev/null; then
		warn "the background service runs from another installation and was left as it is; move it to this one with: $launcher gui background install --handover"
	else
		cat "$work/gui.err" >&2
		warn "the background service was not set up. Retry with: pancode doctor --fix (verified service handover waits until active work finishes)"
	fi
}

finish_install() {
	if [ "$assume_yes" = 1 ] || [ "$install_gui" = 0 ] || [ "$gui_ready" != 1 ] || ! is_desktop_session; then
		print_next_steps
		report_path
		return 0
	fi
	report_path
	printf '\nStart PanCode now?\n  1) PanCode (default)\n  2) Later\nChoice [1]: '
	choice=""
	read -r choice </dev/tty || choice=2
	case "$choice" in
		"" | 1 | [Pp]* | [Yy]*)
			log "next time, open PanCode from $(app_location)."
			window_opened=0
			if [ "$gui_windows" = 1 ]; then
				pt_state_dir="${PANCODE_STATE_DIR:-${PANCODE_HOME:+${PANCODE_HOME%/}/state}}"
				if [ -z "$pt_state_dir" ]; then
					case "${XDG_STATE_HOME:-}" in
						/*) pt_state_dir="${XDG_STATE_HOME%/}/pancode" ;;
						*) pt_state_dir="$HOME/.local/state/pancode" ;;
					esac
				fi
				win_launch_ps1="$("$node_bin" -e 'const fs=require("node:fs"),p=require("node:path");try{const m=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));if(typeof m.appDirectory==="string"&&m.appDirectory&&typeof m.appLocalDirectory==="string"&&fs.existsSync(p.join(m.appLocalDirectory,"launch.ps1")))process.stdout.write(m.appDirectory+"\\launch.ps1")}catch{}' "${pt_state_dir%/}/gui/background/windows.json" 2>/dev/null || true)"
				ps_bin="$(find_windows_powershell 2>/dev/null || true)"
				if [ -n "$win_launch_ps1" ] && [ -n "$ps_bin" ] &&
					"$ps_bin" -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "$win_launch_ps1" </dev/null >/dev/null 2>&1; then
					window_opened=1
				fi
			elif [ "$os" = darwin ]; then
				mac_app="$HOME/Applications/PanCode.app"
				if [ -x "$mac_app/Contents/MacOS/PanCode" ] && open "$mac_app" </dev/null >/dev/null 2>&1; then
					window_opened=1
				fi
			else
				case "${XDG_DATA_HOME:-}" in
					/*) pt_apps_dir="${XDG_DATA_HOME%/}/applications" ;;
					*) pt_apps_dir="$HOME/.local/share/applications" ;;
				esac
				pt_launcher="$("$node_bin" -e 'const fs=require("node:fs");try{const m=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));const l=m&&m.launch&&m.launch.pantermLauncher;if(typeof l==="string"&&l.startsWith("/"))process.stdout.write(l)}catch{}' "$pt_apps_dir/dev.pancode.PanCode.desktop.owner.json" 2>/dev/null || true)"
				if [ -n "$pt_launcher" ] && [ -f "$pt_launcher" ] && [ -x "$pt_launcher" ]; then
					(
						trap '' HUP
						exec "$pt_launcher" </dev/null >/dev/null 2>&1
					) &
					window_opened=1
				fi
			fi
			if [ "$window_opened" != 1 ]; then
				PATH="$bin_dir:$PATH" "$launcher" </dev/tty
			fi
			;;
		*)
			if path_contains_dir "$bin_dir" || should_modify_path; then printf 'Run: pancode\n'; else printf 'Run: %s\n' "$launcher"; fi
			;;
	esac
}

default_data_dir() {
	if [ -n "${PANCODE_DATA_DIR:-}" ]; then
		printf '%s\n' "${PANCODE_DATA_DIR%/}"
	elif [ -n "${PANCODE_HOME:-}" ]; then
		printf '%s/data\n' "${PANCODE_HOME%/}"
	elif [ "$os" = darwin ]; then
		printf '%s/Library/Application Support/pancode/data\n' "$HOME"
	else
		case "${XDG_DATA_HOME:-}" in
			/*) printf '%s/pancode\n' "${XDG_DATA_HOME%/}" ;;
			*) printf '%s/.local/share/pancode\n' "$HOME" ;;
		esac
	fi
}

find_windows_powershell() {
	if [ -x /mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe ]; then
		printf '%s\n' /mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe
		return 0
	fi
	command -v powershell.exe 2>/dev/null || return 1
}

is_wsl_host() {
	[ "$os" = linux ] && [ -n "${WSL_DISTRO_NAME:-}${WSL_INTEROP:-}" ]
}

windows_to_wsl_path() {
	raw_win="$(printf '%s' "$1" | tr -d '\r')"
	case "$raw_win" in
		/*)
			printf '%s\n' "${raw_win%/}"
			return 0
			;;
	esac
	if have wslpath; then
		converted="$(wslpath -u "$raw_win" 2>/dev/null || true)"
		case "$converted" in
			/*)
				printf '%s\n' "${converted%/}"
				return 0
				;;
		esac
	fi
	case "$raw_win" in
		[A-Za-z]:\\* | [A-Za-z]:/*)
			drive="$(printf '%s' "${raw_win%%:*}" | tr 'A-Z' 'a-z')"
			rest="$(printf '%s' "${raw_win#?:}" | tr '\\' '/')"
			rest="${rest%/}"
			printf '/mnt/%s%s\n' "$drive" "$rest"
			return 0
			;;
	esac
	return 1
}

resolve_wsl_localappdata() {
	if [ -n "${LOCALAPPDATA:-}" ]; then
		windows_to_wsl_path "$LOCALAPPDATA" && return 0
	fi
	win_ps="$(find_windows_powershell || true)"
	[ -n "$win_ps" ] || return 1
	if have timeout; then
		win_local="$(timeout 15 "$win_ps" -NoProfile -NonInteractive -Command "[Environment]::GetFolderPath('LocalApplicationData')" </dev/null 2>/dev/null | head -n 1 | tr -d '\r')" || return 1
	else
		win_local="$("$win_ps" -NoProfile -NonInteractive -Command "[Environment]::GetFolderPath('LocalApplicationData')" </dev/null 2>/dev/null | head -n 1 | tr -d '\r')" || return 1
	fi
	[ -n "$win_local" ] || return 1
	windows_to_wsl_path "$win_local"
}

panterm_receipt_field() {
	[ -f "$1" ] || return 0
	sed -n "s/^[[:space:]]*\"$2\": *\"\\([^\"]*\\)\".*/\\1/p" "$1" | head -n 1
}

# True when the installed PanTerm at dir $1 already carries our receipt for archive sha $3
# and its binary $2 still matches the recorded binarySha256.
panterm_already_installed() {
	pt_dir="$1"
	pt_bin="$2"
	pt_sha="$3"
	pt_receipt="$pt_dir/pancode-install.json"
	[ -f "$pt_receipt" ] && [ -f "$pt_dir/$pt_bin" ] || return 1
	[ "$panterm_mode" = wsl ] || [ -x "$pt_dir/$pt_bin" ] || return 1
	[ "$(panterm_receipt_field "$pt_receipt" owner)" = "pancode" ] || return 1
	[ "$(panterm_receipt_field "$pt_receipt" archiveSha256)" = "$pt_sha" ] || return 1
	if [ "$panterm_mode" = wsl ]; then
		[ "$(panterm_receipt_field "$pt_receipt" distro)" = "${WSL_DISTRO_NAME:-}" ] || return 1
	fi
	pt_bin_sha="$(panterm_receipt_field "$pt_receipt" binarySha256)"
	[ -n "$pt_bin_sha" ] && [ "$(sha256_of "$pt_dir/$pt_bin")" = "$pt_bin_sha" ] || return 1
	if [ "$panterm_mode" = darwin ]; then
		[ ! -L "$pt_receipt" ] || return 1
		pt_entries="$(awk '
			/"fileSha256"[ \t]*:[ \t]*\{/ { in_map = 1; next }
			in_map && /^[ \t]*\}/ { in_map = 0; next }
			in_map {
				line = $0
				sub(/^[ \t]*"/, "", line)
				sep = index(line, "\": \"")
				if (sep == 0) next
				rel = substr(line, 1, sep - 1)
				rest = substr(line, sep + 4)
				endq = index(rest, "\"")
				if (endq == 0) next
				sha = substr(rest, 1, endq - 1)
				print sha " " rel
			}
		' "$pt_receipt")"
		[ -n "$pt_entries" ] || return 1
		pt_verified=0
		while IFS= read -r pt_line; do
			pt_fsha="${pt_line%% *}"
			pt_frel="${pt_line#* }"
			case "$pt_frel" in '' | /* | *..* | *\\*) return 1 ;; esac
			[ -f "$pt_dir/$pt_frel" ] && [ ! -L "$pt_dir/$pt_frel" ] || return 1
			[ "$(sha256_of "$pt_dir/$pt_frel")" = "$pt_fsha" ] || return 1
			pt_verified=1
		done <<EOF
$pt_entries
EOF
		[ "$pt_verified" = 1 ] || return 1
	fi
}

# Decides whether and where PanTerm is provisioned on this host:
#   - Linux x64 (glibc >= 2.28): <data>/tools/panterm/<version>/panterm
#   - WSL x64: %LOCALAPPDATA%\PanCode\PanTerm\panterm.exe (Windows side)
#   - macOS (arm64, x64): <data>/tools/panterm/<version>/bundle.noindex/PanTerm.app
#   - Linux glibc < 2.28, musl, arm64 (and WSL arm64): skipped; default terminal fallback
plan_panterm() {
	panterm_mode=none
	panterm_target=""
	panterm_ext=""
	panterm_bin_name=""
	panterm_archive=""
	panterm_asset=""
	panterm_version=""
	panterm_expected_sha=""
	panterm_install_dir=""
	panterm_reused=0
	panterm_changed=0
	wsl_localappdata=""

	case "$os" in
		darwin)
			case "$target" in
				darwin-arm64 | darwin-x64)
					panterm_mode=darwin
					panterm_target="$target"
					panterm_ext=tar.gz
					panterm_bin_name="bundle.noindex/PanTerm.app/Contents/MacOS/panterm"
					return 0
					;;
			esac
			;;
		linux)
			if is_wsl_host && [ "$arch" = x64 ] && { [ -z "${PANCODE_TARGET:-}" ] || [ "$target" = linux-x64 ]; }; then
				panterm_mode=wsl
				panterm_target=win-x64
				panterm_ext=zip
				panterm_bin_name=panterm.exe
				return 0
			fi
			if [ "$target" = linux-x64 ] && [ "$arch" = x64 ] && [ "$libc" = glibc ] && version_ge "$glibc" 2.28; then
				panterm_mode=linux
				panterm_target=linux-x64
				panterm_ext=tar.gz
				panterm_bin_name=panterm
				return 0
			fi
			;;
	esac
}

parse_panterm_version() {
	pv="${1#panterm-}"
	pv="${pv%-"$panterm_target.$panterm_ext"}"
	case "$pv" in
		'' | *..* | */* | *\\* | .* | *[!0-9A-Za-z._-]*)
			fail "a PanCode component failed verification; nothing was installed"
			;;
	esac
	if [ "$panterm_mode" = darwin ]; then
		printf '%s\n' "$pv" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9]+)?$' ||
			fail "a PanCode component failed verification; nothing was installed"
	fi
	printf '%s\n' "$pv"
}

# Fetches (or locates beside --bundle) and verifies the PanTerm archive before activation,
# so a missing or corrupted release asset fails before the active PanCode install moves.
fetch_panterm() {
	case "$panterm_mode" in
		none)
			log "PanCode will open in your terminal"
			return 0
			;;
		wsl)
			wsl_localappdata="$(resolve_wsl_localappdata || true)"
			if [ -z "$wsl_localappdata" ]; then
				panterm_mode=none
				warn "Windows user data folder could not be resolved; PanCode will open in your terminal"
				return 0
			fi
			;;
	esac

	if [ -z "$bundle_arg" ]; then
		pt_matches="$(awk -v tgt="$panterm_target" -v ext="$panterm_ext" '
			{
				sum = tolower($1)
				file = $2
				sub(/\r$/, "", file)
				sub(/^\*/, "", file)
				suf = "-" tgt "." ext
				if (index(file, "panterm-") == 1 && length(file) > 8 + length(suf) && substr(file, length(file) - length(suf) + 1) == suf) {
					print sum " " file
				}
			}
		' "$work/SHA256SUMS")"
		pt_count=0
		if [ -n "$pt_matches" ]; then
			pt_count="$(printf '%s\n' "$pt_matches" | wc -l | tr -d ' ')"
		fi
		if [ "$pt_count" -eq 0 ]; then
			if ! version_ge "${resolved%%-*}" 0.9.9; then
				return 0
			fi
			fail "a PanCode component is missing from the release for $resolved; nothing was installed"
		fi
		[ "$pt_count" -eq 1 ] || fail "a PanCode component failed verification; nothing was installed"
		panterm_expected_sha="${pt_matches%% *}"
		panterm_asset="${pt_matches#* }"
		case "$panterm_expected_sha" in
			*[!0-9a-f]*) fail "a PanCode component failed verification; nothing was installed" ;;
		esac
		[ "${#panterm_expected_sha}" -eq 64 ] || fail "a PanCode component failed verification; nothing was installed"
		panterm_version="$(parse_panterm_version "$panterm_asset")"
		if [ "$panterm_mode" = wsl ]; then
			panterm_install_dir="$wsl_localappdata/PanCode/PanTerm"
		else
			panterm_install_dir="$(default_data_dir)/tools/panterm/$panterm_version"
		fi
		if panterm_already_installed "$panterm_install_dir" "$panterm_bin_name" "$panterm_expected_sha"; then
			panterm_reused=1
			return 0
		fi
		download "$release_base/v$resolved/$panterm_asset" "$work/$panterm_asset" || {
			why="$(download_failure)"
			fail "could not download a PanCode component${why:+ ($why)}; nothing was installed"
		}
		pt_actual="$(sha256_of "$work/$panterm_asset")"
		[ "$pt_actual" = "$panterm_expected_sha" ] || fail "a PanCode component failed verification; nothing was installed"
		panterm_archive="$work/$panterm_asset"
		return 0
	fi

	# --bundle offline install: zero network calls; verify a sibling archive against SHA256SUMS or .sha256.
	bundle_dir="$(dirname "$bundle_file")"
	pt_count=0
	pt_found=""
	for pt_candidate in "$bundle_dir"/panterm-*-"$panterm_target.$panterm_ext"; do
		[ -f "$pt_candidate" ] || continue
		pt_count=$((pt_count + 1))
		pt_found="$pt_candidate"
	done
	if [ "$pt_count" -gt 1 ]; then
		fail "multiple copies of an optional PanCode component were found beside $bundle_file; keep only one and rerun"
	fi
	if [ "$pt_count" -eq 0 ]; then
		log "PanCode will open in your terminal"
		return 0
	fi
	panterm_archive="$pt_found"
	panterm_asset="$(basename "$pt_found")"
	panterm_version="$(parse_panterm_version "$panterm_asset")"
	pt_actual="$(sha256_of "$panterm_archive")"
	pt_sums_sha=""
	pt_sidecar_sha=""
	if [ -f "$bundle_dir/SHA256SUMS" ]; then
		pt_sums_sha="$(awk -v file="$panterm_asset" '
			{
				f = $2
				sub(/\r$/, "", f)
				sub(/^\*/, "", f)
				if (f == file) {
					print tolower($1)
					exit
				}
			}
		' "$bundle_dir/SHA256SUMS")"
		if [ -n "$pt_sums_sha" ]; then
			case "$pt_sums_sha" in
				*[!0-9a-f]*) fail "a PanCode component failed verification; nothing was installed" ;;
			esac
			[ "${#pt_sums_sha}" -eq 64 ] || fail "a PanCode component failed verification; nothing was installed"
		fi
	fi
	if [ -f "$panterm_archive.sha256" ]; then
		pt_sidecar_line="$(awk 'NF { print tolower($1) " " $2; exit }' "$panterm_archive.sha256" | tr -d '\r')"
		pt_sidecar_sha="${pt_sidecar_line%% *}"
		pt_sidecar_name="${pt_sidecar_line#* }"
		[ "$pt_sidecar_name" != "$pt_sidecar_line" ] || pt_sidecar_name=""
		pt_sidecar_name="${pt_sidecar_name#\*}"
		case "$pt_sidecar_sha" in
			'' | *[!0-9a-f]*) fail "a PanCode component failed verification; nothing was installed" ;;
		esac
		[ "${#pt_sidecar_sha}" -eq 64 ] || fail "a PanCode component failed verification; nothing was installed"
		if [ -n "$pt_sidecar_name" ] && [ "$pt_sidecar_name" != "$panterm_asset" ]; then
			fail "a PanCode component failed verification; nothing was installed"
		fi
	fi
	if [ -n "$pt_sums_sha" ] && [ -n "$pt_sidecar_sha" ] && [ "$pt_sums_sha" != "$pt_sidecar_sha" ]; then
		fail "a PanCode component failed verification; nothing was installed"
	fi
	pt_expected=""
	if [ -n "$pt_sums_sha" ]; then
		pt_expected="$pt_sums_sha"
	elif [ -n "$pt_sidecar_sha" ]; then
		pt_expected="$pt_sidecar_sha"
	else
		warn "skipped an unverified optional PanCode component beside $bundle_file; PanCode will open in your terminal"
		panterm_archive=""
		return 0
	fi
	[ "$pt_actual" = "$pt_expected" ] || fail "a PanCode component failed verification; nothing was installed"
	panterm_expected_sha="$pt_actual"
	if [ "$panterm_mode" = wsl ]; then
		panterm_install_dir="$wsl_localappdata/PanCode/PanTerm"
	else
		panterm_install_dir="$(default_data_dir)/tools/panterm/$panterm_version"
	fi
	if panterm_already_installed "$panterm_install_dir" "$panterm_bin_name" "$panterm_expected_sha"; then
		panterm_reused=1
	fi
}

# WSL opens Windows PanTerm tabs by running panterm.exe, and a drvfs mount with metadata keeps the 0644 a plain
# write gives it, so the installed or reused binary gets its exec bit here.
panterm_wsl_exec_bit() {
	pt_exe="$panterm_install_dir/$panterm_bin_name"
	[ "$panterm_mode" = wsl ] && [ -f "$pt_exe" ] && [ ! -x "$pt_exe" ] || return 0
	chmod 0755 "$pt_exe" 2>/dev/null || warn "PanCode cannot open window tabs until the Windows desktop component is executable; run pancode doctor --fix"
}

# Unpacks the verified PanTerm archive into the contract location and writes pancode-install.json.
# Runs before offer_gui so desktop/Start Menu setup finds PanTerm.
install_panterm() {
	case "$panterm_mode" in
		none) return 0 ;;
	esac
	if [ "$panterm_reused" = 1 ]; then
		panterm_wsl_exec_bit
		[ "$panterm_mode" != wsl ] || return 0
	else
		[ -n "$panterm_archive" ] || return 0
	fi
	pt_data_root="$(default_data_dir)"
	pt_status=0
	"$node_bin" -e '
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const zlib = require("node:zlib");
const { execFileSync } = require("node:child_process");

const [
	mode, archivePath, destDir, workDir, version, target, asset,
	archiveSha256, binName, distro, forceFlag, dataRoot, installRoot, reusedFlag,
] = process.argv.slice(1);
const force = forceFlag === "1";

function recordAndPrunePantermVersions(parent) {
	const keep = new Set([version]);
	if (installRoot) {
		const versionsDir = path.join(installRoot, "versions");
		const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
		try {
			const rec = JSON.parse(fs.readFileSync(path.join(installRoot, "install.json"), "utf8"));
			const cur = typeof rec?.current === "string" && rec.current ? real(rec.current) : "";
			if (cur && cur.startsWith(real(versionsDir) + path.sep) && fs.lstatSync(cur).isDirectory()) {
				fs.writeFileSync(path.join(cur, ".pancode-panterm-version"), version + "\n");
			}
		} catch {}
		try {
			for (const name of fs.readdirSync(versionsDir)) {
				if (name.startsWith(".")) continue;
				const prefix = path.join(versionsDir, name);
				try {
					if (fs.existsSync(path.join(prefix, ".pancode-refused-candidate"))) continue;
					const v = fs.readFileSync(path.join(prefix, ".pancode-panterm-version"), "utf8").trim();
					if (v) keep.add(v);
				} catch {}
			}
		} catch {}
	}
	const now = Date.now();
	let entries;
	try { entries = fs.readdirSync(parent); } catch { return; }
	for (const entry of entries) {
		if (keep.has(entry)) continue;
		const full = path.join(parent, entry);
		let st;
		try { st = fs.lstatSync(full); } catch { continue; }
		if (!st.isDirectory()) continue;
		if (/^\..+\.(?:replaced|incomplete)-/.test(entry)) {
			if (now - st.mtimeMs >= 3600000) {
				try { fs.rmSync(full, { recursive: true, force: true }); } catch {}
			}
			continue;
		}
		if (entry.startsWith(".")) continue;
		try {
			const siblingReceipt = JSON.parse(fs.readFileSync(path.join(full, "pancode-install.json"), "utf8"));
			if (siblingReceipt && siblingReceipt.owner === "pancode") {
				fs.rmSync(full, { recursive: true, force: true });
			}
		} catch {}
	}
}

if (reusedFlag === "1") {
	recordAndPrunePantermVersions(path.dirname(destDir));
	process.exit(0);
}

function sha256(buf) {
	return crypto.createHash("sha256").update(buf).digest("hex");
}

function cleanArchiveRel(raw) {
	if (!raw || raw.includes("\0") || raw.includes("\\")) throw new Error("unsafe archive member: " + raw);
	const norm = raw.replace(/^\.\//, "");
	if (norm.startsWith("/") || /^[A-Za-z]:/.test(norm)) throw new Error("absolute archive member: " + raw);
	const parts = norm.split("/");
	if (parts.some((p) => p === ".." || p === ".")) throw new Error("traversal archive member: " + raw);
	if (parts[0] !== "panterm") throw new Error("unexpected archive root: " + raw);
	const rel = parts.slice(1).join("/");
	if (!rel) return null;
	if (parts.slice(1).some((p) => !p)) throw new Error("malformed archive member: " + raw);
	return rel;
}

function readZip(file) {
	const buf = fs.readFileSync(file);
	const minEnd = Math.max(0, buf.length - 22 - 65535);
	let eocd = -1;
	for (let i = buf.length - 22; i >= minEnd; i--) {
		if (buf.readUInt32LE(i) === 0x06054b50) {
			const commentLen = buf.readUInt16LE(i + 20);
			if (i + 22 + commentLen === buf.length) { eocd = i; break; }
		}
	}
	if (eocd < 0) throw new Error("invalid zip archive (missing EOCD): " + file);
	const entryCount = buf.readUInt16LE(eocd + 10);
	const cdSize = buf.readUInt32LE(eocd + 12);
	const cdOffset = buf.readUInt32LE(eocd + 16);
	if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
		throw new Error("ZIP64 archives are not supported");
	}
	const files = new Map();
	let pos = cdOffset;
	for (let i = 0; i < entryCount; i++) {
		if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== 0x02014b50) {
			throw new Error("corrupt zip central directory: " + file);
		}
		const flags = buf.readUInt16LE(pos + 8);
		const method = buf.readUInt16LE(pos + 10);
		const crc = buf.readUInt32LE(pos + 16);
		const compSize = buf.readUInt32LE(pos + 20);
		const uncompSize = buf.readUInt32LE(pos + 24);
		const nameLen = buf.readUInt16LE(pos + 28);
		const extraLen = buf.readUInt16LE(pos + 30);
		const commentLen = buf.readUInt16LE(pos + 32);
		const extAttr = buf.readUInt32LE(pos + 38);
		const localOffset = buf.readUInt32LE(pos + 42);
		const rawName = buf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
		pos += 46 + nameLen + extraLen + commentLen;
		if ((flags & 1) !== 0) throw new Error("encrypted zip entry unsupported: " + rawName);
		const unixType = (extAttr >>> 16) & 0o170000;
		if (unixType === 0o120000) throw new Error("symlink entry refused in zip: " + rawName);
		if (rawName.endsWith("/")) {
			const trimmed = rawName.replace(/^\.\//, "").replace(/\/+$/, "");
			if (trimmed && trimmed !== ".") cleanArchiveRel(trimmed);
			continue;
		}
		const rel = cleanArchiveRel(rawName);
		if (!rel) continue;
		if (files.has(rel)) throw new Error("duplicate archive entry: " + rel);
		if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) {
			throw new Error("corrupt zip local header for: " + rawName);
		}
		const lNameLen = buf.readUInt16LE(localOffset + 26);
		const lExtraLen = buf.readUInt16LE(localOffset + 28);
		const dataStart = localOffset + 30 + lNameLen + lExtraLen;
		if (dataStart + compSize > buf.length) throw new Error("truncated zip entry: " + rawName);
		const comp = buf.subarray(dataStart, dataStart + compSize);
		let data;
		if (method === 0) data = Buffer.from(comp);
		else if (method === 8) data = zlib.inflateRawSync(comp);
		else throw new Error("unsupported zip compression method " + method + " for " + rawName);
		if (data.length !== uncompSize) throw new Error("size mismatch in zip entry: " + rawName);
		if ((zlib.crc32(data) >>> 0) !== crc) throw new Error("CRC32 mismatch in zip entry: " + rawName);
		files.set(rel, data);
	}
	return files;
}

function readTarGz(file) {
	const listing = execFileSync("tar", ["-tvzf", file], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
	for (const line of listing.split(/\r?\n/)) {
		if (!line.trim()) continue;
		const type = line[0];
		if (type !== "-" && type !== "d") throw new Error("non-regular tar entry refused: " + line);
	}
	const names = execFileSync("tar", ["-tzf", file], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 })
		.split(/\r?\n/)
		.filter(Boolean);
	for (const raw of names) {
		if (raw.endsWith("/")) {
			const trimmed = raw.replace(/^\.\//, "").replace(/\/+$/, "");
			if (trimmed === "" || trimmed === ".") continue;
			cleanArchiveRel(trimmed);
			continue;
		}
		cleanArchiveRel(raw);
	}
	const extractDir = path.join(workDir, "panterm-extract");
	fs.rmSync(extractDir, { recursive: true, force: true });
	fs.mkdirSync(extractDir, { recursive: true });
	execFileSync("tar", ["-xzf", file, "-C", extractDir]);
	const rootDir = path.join(extractDir, "panterm");
	if (!fs.existsSync(rootDir) || !fs.lstatSync(rootDir).isDirectory()) {
		throw new Error("archive did not extract expected root directory");
	}
	const files = new Map();
	const walk = (dir, prefix) => {
		for (const name of fs.readdirSync(dir)) {
			const full = path.join(dir, name);
			const st = fs.lstatSync(full);
			if (st.isSymbolicLink()) throw new Error("symlink refused in extracted archive");
			const rel = prefix ? prefix + "/" + name : name;
			if (st.isDirectory()) walk(full, rel);
			else if (st.isFile()) files.set(rel, fs.readFileSync(full));
			else throw new Error("non-regular entry refused in extracted archive");
		}
	};
	walk(rootDir, "");
	return files;
}

function parseTarNumber(buf, start, len) {
	if ((buf[start] & 0x80) !== 0) {
		let n = 0;
		for (let i = start + 1; i < start + len; i++) n = n * 256 + buf[i];
		return n;
	}
	const text = buf.subarray(start, start + len).toString("ascii").replace(/\0.*$/, "").trim();
	if (!text) return 0;
	if (!/^[0-7]+$/.test(text)) throw new Error("invalid tar octal field: " + text);
	return parseInt(text, 8);
}

function parsePaxRecords(payload) {
	const allowed = new Set(["path", "linkpath", "size"]);
	const out = {};
	let pos = 0;
	while (pos < payload.length) {
		const sp = payload.indexOf(0x20, pos);
		if (sp < 0) throw new Error("corrupt PAX header record");
		const recLen = parseInt(payload.subarray(pos, sp).toString("ascii"), 10);
		if (!Number.isFinite(recLen) || recLen <= sp - pos + 1 || pos + recLen > payload.length) {
			throw new Error("corrupt PAX header record");
		}
		const body = payload.subarray(sp + 1, pos + recLen).toString("utf8").replace(/\n$/, "");
		const eq = body.indexOf("=");
		if (eq <= 0) throw new Error("corrupt PAX header key");
		const key = body.slice(0, eq);
		if (!allowed.has(key)) throw new Error("disallowed PAX key in macOS archive: " + key);
		out[key] = body.slice(eq + 1);
		pos += recLen;
	}
	return out;
}

function isThinMachOForCpu(buf, expectedCpu) {
	if (!buf || buf.length < 8) return false;
	const magic = buf.readUInt32BE(0);
	if (magic === 0xcffaedfe) return buf.readUInt32LE(4) === expectedCpu;
	if (magic === 0xfeedfacf) return buf.readUInt32BE(4) === expectedCpu;
	return false;
}

function isMachOForTarget(buf, targetName) {
	const expectedCpu = targetName === "darwin-arm64" ? 0x0100000c : (targetName === "darwin-x64" ? 0x01000007 : 0);
	if (!expectedCpu || !buf || buf.length < 8) return false;
	if (isThinMachOForCpu(buf, expectedCpu)) return true;
	const magic = buf.readUInt32BE(0);
	if (magic === 0xcafebabe || magic === 0xcafebabf || magic === 0xbebafeca || magic === 0xbfbafeca) {
		const be = magic === 0xcafebabe || magic === 0xcafebabf;
		const is64 = magic === 0xcafebabf || magic === 0xbfbafeca;
		const entrySize = is64 ? 32 : 20;
		const count = be ? buf.readUInt32BE(4) : buf.readUInt32LE(4);
		const headerEnd = 8 + count * entrySize;
		if (count === 0 || count > 64 || headerEnd > buf.length) return false;
		for (let i = 0; i < count; i++) {
			const base = 8 + i * entrySize;
			const cpu = be ? buf.readUInt32BE(base) : buf.readUInt32LE(base);
			if (cpu !== expectedCpu) continue;
			const sliceOffset = is64
				? Number(be ? buf.readBigUInt64BE(base + 8) : buf.readBigUInt64LE(base + 8))
				: (be ? buf.readUInt32BE(base + 8) : buf.readUInt32LE(base + 8));
			const sliceSize = is64
				? Number(be ? buf.readBigUInt64BE(base + 16) : buf.readBigUInt64LE(base + 16))
				: (be ? buf.readUInt32BE(base + 12) : buf.readUInt32LE(base + 12));
			if (!Number.isSafeInteger(sliceOffset) || !Number.isSafeInteger(sliceSize)) continue;
			if (sliceOffset < headerEnd || sliceSize < 8 || sliceOffset + sliceSize > buf.length) continue;
			if (isThinMachOForCpu(buf.subarray(sliceOffset, sliceOffset + sliceSize), expectedCpu)) return true;
		}
		return false;
	}
	return false;
}

function validateDarwinTarGz(file, targetName) {
	const raw = zlib.gunzipSync(fs.readFileSync(file));
	const dirs = new Set();
	const regFiles = new Map();
	const symlinks = new Map();
	let pendingLongName = null;
	let pendingLongLink = null;
	let pendingPax = null;
	let offset = 0;
	while (offset + 512 <= raw.length) {
		const header = raw.subarray(offset, offset + 512);
		let allZero = true;
		for (let i = 0; i < 512; i++) {
			if (header[i] !== 0) { allZero = false; break; }
		}
		if (allZero) break;
		const recordedSum = parseTarNumber(header, 148, 8);
		let computedSum = 0;
		for (let i = 0; i < 512; i++) computedSum += i >= 148 && i < 156 ? 32 : header[i];
		if (computedSum !== recordedSum) throw new Error("corrupt tar header checksum");
		const rawName = header.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
		const prefix = header.subarray(345, 500).toString("utf8").replace(/\0.*$/, "");
		const linkName = header.subarray(157, 257).toString("utf8").replace(/\0.*$/, "");
		const mode = parseTarNumber(header, 100, 8);
		const typeflag = String.fromCharCode(header[156]);
		const isMeta = typeflag === "L" || typeflag === "K" || typeflag === "x";
		if (!isMeta && (mode & 0o6000) !== 0) throw new Error("special mode bit refused in macOS archive");
		const headerSize = parseTarNumber(header, 124, 12);
		const size = !isMeta && pendingPax && pendingPax.size !== undefined ? parseInt(pendingPax.size, 10) : headerSize;
		if (!Number.isFinite(size) || size < 0) throw new Error("invalid tar entry size");
		const dataStart = offset + 512;
		const fullBlocks = Math.ceil(size / 512) * 512;
		if (dataStart + size > raw.length) throw new Error("truncated tar entry");
		const payload = raw.subarray(dataStart, dataStart + size);
		offset = dataStart + fullBlocks;
		if (typeflag === "L") { pendingLongName = payload.toString("utf8").replace(/\0.*$/, ""); continue; }
		if (typeflag === "K") { pendingLongLink = payload.toString("utf8").replace(/\0.*$/, ""); continue; }
		if (typeflag === "x") { pendingPax = parsePaxRecords(payload); continue; }
		const fullName = (pendingPax && pendingPax.path !== undefined) ? pendingPax.path : (pendingLongName !== null ? pendingLongName : (prefix ? prefix + "/" + rawName : rawName));
		const fullLink = (pendingPax && pendingPax.linkpath !== undefined) ? pendingPax.linkpath : (pendingLongLink !== null ? pendingLongLink : linkName);
		pendingLongName = null;
		pendingLongLink = null;
		pendingPax = null;
		if (!fullName || fullName.includes("\0") || fullName.includes("\\")) throw new Error("unsafe archive member");
		const isDir = typeflag === "5";
		let norm = fullName.replace(/^\.\//, "");
		if (isDir) norm = norm.replace(/\/+$/, "");
		if (isDir && (norm === "" || norm === ".")) continue;
		if (norm.startsWith("/") || /^[A-Za-z]:/.test(norm) || norm.endsWith("/")) throw new Error("unsafe archive member path");
		const parts = norm.split("/");
		if (parts[0] !== "PanTerm.app") throw new Error("unexpected macOS archive root");
		if (parts.some((p) => !p || p === "." || p === ".." || p.startsWith("._") || p === ".DS_Store")) {
			throw new Error("unsafe macOS archive component");
		}
		const rel = parts.slice(1).join("/");
		if (isDir) {
			if (regFiles.has(rel) || symlinks.has(rel)) throw new Error("duplicate macOS archive member");
			dirs.add(rel);
			continue;
		}
		if (!rel) throw new Error("bundle root must be a directory");
		if (dirs.has(rel) || regFiles.has(rel) || symlinks.has(rel)) throw new Error("duplicate macOS archive member");
		if (typeflag === "2") {
			if (!fullLink || fullLink.startsWith("/") || fullLink.includes("\0") || fullLink.includes("\\")) {
				throw new Error("unsafe macOS bundle symlink");
			}
			symlinks.set(rel, fullLink);
			continue;
		}
		if (typeflag !== "0" && typeflag !== "\0") throw new Error("unsupported tar entry type in macOS archive");
		regFiles.set(rel, payload);
	}
	const allRel = [...dirs, ...regFiles.keys(), ...symlinks.keys()];
	for (const rel of allRel) {
		if (!rel) continue;
		const parts = rel.split("/");
		for (let i = 1; i < parts.length; i++) {
			if (symlinks.has(parts.slice(0, i).join("/"))) throw new Error("archive member traverses symlink");
		}
	}
	for (const [linkRel, linkTarget] of symlinks.entries()) {
		const parentParts = linkRel.includes("/") ? linkRel.slice(0, linkRel.lastIndexOf("/")).split("/") : [];
		const cur = [...parentParts];
		const pending = linkTarget.split("/");
		let hops = 0;
		while (pending.length > 0) {
			const seg = pending.shift();
			if (!seg || seg === ".") continue;
			if (seg === "..") {
				if (cur.length === 0) throw new Error("macOS bundle symlink escapes app");
				cur.pop();
				continue;
			}
			cur.push(seg);
			const joined = cur.join("/");
			if (symlinks.has(joined)) {
				hops += 1;
				if (hops > 40) throw new Error("macOS bundle symlink loop");
				cur.pop();
				const next = symlinks.get(joined).split("/");
				for (let k = next.length - 1; k >= 0; k--) pending.unshift(next[k]);
			}
		}
		if (cur.length === 0) throw new Error("macOS bundle symlink targets app root");
	}
	if (!regFiles.has("Contents/Info.plist")) throw new Error("macOS archive missing Info.plist");
	const binPayload = regFiles.get("Contents/MacOS/panterm");
	if (!isMachOForTarget(binPayload, targetName)) throw new Error("macOS archive missing valid Mach-O executable for target");
	const expectedFiles = new Map();
	for (const [rel, payload] of regFiles.entries()) {
		expectedFiles.set("bundle.noindex/PanTerm.app/" + rel, sha256(payload));
	}
	return { symlinks, expectedFiles };
}

function swapAndPruneVersionDir(staging, destDir, parent, version, dataRoot) {
	if (!fs.existsSync(dataRoot)) {
		fs.mkdirSync(dataRoot, { recursive: true, mode: 0o700 });
		try { fs.writeFileSync(path.join(dataRoot, ".pancode-root"), "data\n", { flag: "wx" }); } catch {}
	}
	const stamp = process.pid + "-" + Date.now().toString(36);
	const retired = path.join(parent, "." + version + ".replaced-" + stamp);
	let retiredOld = false;
	try {
		let destExists = false;
		try {
			fs.lstatSync(destDir);
			destExists = true;
		} catch {}
		if (destExists) {
			let owned = false;
			try {
				const st = fs.lstatSync(destDir);
				if (st.isDirectory() && !st.isSymbolicLink()) {
					const receiptPath = path.join(destDir, "pancode-install.json");
					const rSt = fs.lstatSync(receiptPath);
					if (rSt.isFile() && !rSt.isSymbolicLink()) {
						const parsed = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
						if (parsed && parsed.owner === "pancode") owned = true;
					}
				}
			} catch {}
			if (!owned && !force) {
				throw new Error("target directory already exists without a PanCode receipt; move it aside or rerun with --force");
			}
			fs.renameSync(destDir, retired);
			retiredOld = true;
		}
		fs.renameSync(staging, destDir);
		try {
			const parentFd = fs.openSync(parent, "r");
			try { fs.fsyncSync(parentFd); } finally { fs.closeSync(parentFd); }
		} catch {}
		if (retiredOld) {
			fs.rmSync(retired, { recursive: true, force: true });
			retiredOld = false;
		}
	} catch (err) {
		fs.rmSync(staging, { recursive: true, force: true });
		if (retiredOld && !fs.existsSync(destDir)) {
			try { fs.renameSync(retired, destDir); } catch {}
		}
		throw err;
	}
	recordAndPrunePantermVersions(parent);
}

if (mode === "darwin") {
	if (!/^\d+\.\d+\.\d+(?:-\d+)?$/.test(version)) throw new Error("invalid macOS version directory");
	const { symlinks, expectedFiles } = validateDarwinTarGz(archivePath, target);
	if (!fs.existsSync(dataRoot)) {
		fs.mkdirSync(dataRoot, { recursive: true, mode: 0o700 });
		try { fs.writeFileSync(path.join(dataRoot, ".pancode-root"), "data\n", { flag: "wx" }); } catch {}
	}
	const parent = path.dirname(destDir);
	fs.mkdirSync(parent, { recursive: true });
	const stamp = process.pid + "-" + Date.now().toString(36);
	const staging = path.join(parent, "." + version + ".incomplete-" + stamp);
	try {
		const bundleParent = path.join(staging, "bundle.noindex");
		fs.mkdirSync(bundleParent, { recursive: true, mode: 0o755 });
		execFileSync("tar", ["-xzf", archivePath, "-C", bundleParent]);
		const appRoot = path.join(bundleParent, "PanTerm.app");
		const appStat = fs.lstatSync(appRoot);
		if (!appStat.isDirectory() || appStat.isSymbolicLink()) {
			throw new Error("extracted macOS archive missing PanTerm.app directory");
		}
		const fileHashes = new Map();
		const extractedSymlinks = new Set();
		const walkApp = (dir, prefix) => {
			for (const name of fs.readdirSync(dir)) {
				const full = path.join(dir, name);
				const st = fs.lstatSync(full);
				const rel = prefix ? prefix + "/" + name : name;
				if (st.isSymbolicLink()) {
					if (symlinks.get(rel) !== fs.readlinkSync(full)) {
						throw new Error("unexpected symlink after macOS extract");
					}
					extractedSymlinks.add(rel);
					continue;
				}
				if (st.isDirectory()) {
					walkApp(full, rel);
				} else if (st.isFile()) {
					fileHashes.set("bundle.noindex/PanTerm.app/" + rel, sha256(fs.readFileSync(full)));
				} else {
					throw new Error("non-regular entry in extracted macOS bundle");
				}
			}
		};
		walkApp(appRoot, "");
		if (extractedSymlinks.size !== symlinks.size) throw new Error("extracted macOS symlink set differs from archive");
		if (fileHashes.size !== expectedFiles.size) throw new Error("extracted macOS file count differs from archive");
		for (const [key, hash] of fileHashes.entries()) {
			if (expectedFiles.get(key) !== hash) throw new Error("extracted macOS file hash differs from archive: " + key);
		}
		const extractedBin = path.join(staging, ...binName.split("/"));
		const binStat = fs.lstatSync(extractedBin);
		if (!binStat.isFile() || binStat.isSymbolicLink()) throw new Error("extracted macOS executable missing");
		const binBuf = fs.readFileSync(extractedBin);
		if (!isMachOForTarget(binBuf, target)) throw new Error("extracted macOS executable invalid for target");
		if ((binStat.mode & 0o111) === 0) fs.chmodSync(extractedBin, 0o755);
		const binarySha256 = sha256(binBuf);
		const sortedRel = [...fileHashes.keys()].sort();
		const fileSha256 = Object.fromEntries(sortedRel.map((rel) => [rel, fileHashes.get(rel)]));
		const receipt = {
			schema: 1,
			owner: "pancode",
			id: "panterm",
			version,
			target,
			archive: asset,
			archiveSha256,
			binary: binName,
			binarySha256,
			files: sortedRel,
			fileSha256,
			installedAt: new Date().toISOString(),
		};
		const receiptFd = fs.openSync(path.join(staging, "pancode-install.json"), "w", 0o644);
		try {
			fs.writeFileSync(receiptFd, JSON.stringify(receipt, null, 2) + "\n");
			fs.fsyncSync(receiptFd);
		} finally {
			fs.closeSync(receiptFd);
		}
		try {
			const dirFd = fs.openSync(staging, "r");
			try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
		} catch {}
	} catch (err) {
		fs.rmSync(staging, { recursive: true, force: true });
		throw err;
	}
	swapAndPruneVersionDir(staging, destDir, parent, version, dataRoot);
	process.exit(0);
}

const files = mode === "wsl" ? readZip(archivePath) : readTarGz(archivePath);
const binBytes = files.get(binName);
if (!binBytes || binBytes.length === 0) {
	throw new Error("archive is missing required executable");
}
const binarySha256 = sha256(binBytes);
const sortedRel = [...files.keys()].sort();
const fileSha256 = Object.fromEntries(sortedRel.map((rel) => [rel, sha256(files.get(rel))]));
const receipt = {
	schema: 1,
	owner: "pancode",
	id: "panterm",
	version,
	target,
	...(mode === "wsl" ? { distro } : {}),
	archive: asset,
	archiveSha256,
	binary: binName,
	binarySha256,
	files: sortedRel,
	fileSha256,
	installedAt: new Date().toISOString(),
};
const receiptJson = JSON.stringify(receipt, null, 2) + "\n";

if (mode === "linux") {
	if (!fs.existsSync(dataRoot)) {
		fs.mkdirSync(dataRoot, { recursive: true, mode: 0o700 });
		try { fs.writeFileSync(path.join(dataRoot, ".pancode-root"), "data\n", { flag: "wx" }); } catch {}
	}
	const parent = path.dirname(destDir);
	fs.mkdirSync(parent, { recursive: true });
	const stamp = process.pid + "-" + Date.now().toString(36);
	const staging = path.join(parent, "." + version + ".incomplete-" + stamp);
	const retired = path.join(parent, "." + version + ".replaced-" + stamp);
	let retiredOld = false;
	try {
		fs.mkdirSync(staging, { recursive: true });
		for (const rel of sortedRel) {
			const out = path.join(staging, ...rel.split("/"));
			fs.mkdirSync(path.dirname(out), { recursive: true });
			fs.writeFileSync(out, files.get(rel), { mode: rel === binName ? 0o755 : 0o644 });
			if (rel === binName) fs.chmodSync(out, 0o755);
		}
		fs.writeFileSync(path.join(staging, "pancode-install.json"), receiptJson, { mode: 0o644 });
		if (fs.existsSync(destDir)) {
			fs.renameSync(destDir, retired);
			retiredOld = true;
		}
		fs.renameSync(staging, destDir);
		if (retiredOld) {
			fs.rmSync(retired, { recursive: true, force: true });
			retiredOld = false;
		}
	} catch (err) {
		fs.rmSync(staging, { recursive: true, force: true });
		if (retiredOld && !fs.existsSync(destDir)) {
			try { fs.renameSync(retired, destDir); } catch {}
		}
		throw err;
	}
	recordAndPrunePantermVersions(parent);
} else {
	const existingReceiptPath = path.join(destDir, "pancode-install.json");
	let existingReceipt = null;
	if (fs.existsSync(existingReceiptPath)) {
		try {
			const parsed = JSON.parse(fs.readFileSync(existingReceiptPath, "utf8"));
			if (parsed && parsed.owner === "pancode") existingReceipt = parsed;
		} catch {}
	}
	const existingBin = path.join(destDir, binName);
	if (fs.existsSync(existingBin) && !existingReceipt) {
		const existingSha = sha256(fs.readFileSync(existingBin));
		if (existingSha !== binarySha256 && !force) {
			throw new Error("target executable already exists and cannot be verified as PanCode'\''s; move it aside or rerun with --force");
		}
	}
	fs.mkdirSync(destDir, { recursive: true });
	const sweepOld = (dir) => {
		for (const entry of fs.readdirSync(dir)) {
			const full = path.join(dir, entry);
			let st;
			try { st = fs.lstatSync(full); } catch { continue; }
			if (st.isDirectory()) sweepOld(full);
			else if (/\.old$/i.test(entry)) {
				try { fs.rmSync(full, { force: true }); } catch {}
			}
		}
	};
	sweepOld(destDir);
	const writeAtomicWin = (targetFile, data) => {
		fs.mkdirSync(path.dirname(targetFile), { recursive: true });
		const tmp = targetFile + "." + process.pid + ".tmp";
		try {
			fs.writeFileSync(tmp, data);
			try {
				fs.renameSync(tmp, targetFile);
			} catch (err) {
				if (!["EBUSY", "EPERM", "EACCES"].includes(err && err.code) || !fs.existsSync(targetFile)) throw err;
				const aside = targetFile + "." + process.pid + ".old";
				fs.renameSync(targetFile, aside);
				try {
					fs.renameSync(tmp, targetFile);
				} catch (err2) {
					try { fs.renameSync(aside, targetFile); } catch {}
					throw err2;
				}
			}
		} finally {
			fs.rmSync(tmp, { force: true });
		}
	};
	for (const rel of sortedRel) {
		writeAtomicWin(path.join(destDir, ...rel.split("/")), files.get(rel));
	}
	if (existingReceipt && Array.isArray(existingReceipt.files)) {
		const nextSet = new Set(sortedRel);
		for (const prev of existingReceipt.files) {
			const prevPath = typeof prev === "string" ? prev : (prev && typeof prev.path === "string" ? prev.path : "");
			if (!prevPath || nextSet.has(prevPath) || prevPath.includes("..") || prevPath.startsWith("/")) continue;
			try { fs.rmSync(path.join(destDir, ...prevPath.split("/")), { force: true }); } catch {}
		}
	}
	writeAtomicWin(existingReceiptPath, Buffer.from(receiptJson, "utf8"));
}
' "$panterm_mode" "$panterm_archive" "$panterm_install_dir" "$work" "$panterm_version" "$panterm_target" "$panterm_asset" "$panterm_expected_sha" "$panterm_bin_name" "${WSL_DISTRO_NAME:-}" "$force" "$pt_data_root" "$install_root" "$panterm_reused" </dev/null >/dev/null 2>&1 || pt_status=$?
	[ "$panterm_reused" != 1 ] || return 0
	if [ "$pt_status" != 0 ] || [ ! -f "$panterm_install_dir/$panterm_bin_name" ]; then
		pt_rerun="curl -fsSL https://pancode.dev/install.sh | sh"
		[ -z "$bundle_arg" ] || pt_rerun="sh install.sh --bundle $bundle_file"
		warn "PanCode is installed, but an optional desktop component could not be set up; PanCode will open in your terminal. Rerun the installer to retry: $pt_rerun"
		return 0
	fi
	panterm_wsl_exec_bit
	panterm_changed=1
}

default_install_root() {
	if [ -n "${PANCODE_INSTALL_DIR:-}" ]; then
		printf '%s\n' "$PANCODE_INSTALL_DIR"
	elif [ -n "${PANCODE_HOME:-}" ]; then
		printf '%s/install\n' "${PANCODE_HOME%/}"
	elif [ "$(uname -s 2>/dev/null)" = Darwin ]; then
		printf '%s/Library/Application Support/pancode/install\n' "$HOME"
	else
		# A sibling of the data root ($XDG_DATA_HOME/pancode), never inside it:
		# `pancode reset` and `uninstall --keep-config` delete the data root and
		# must not delete the Node that runs them. The XDG spec reads an empty or
		# relative value as unset.
		case "${XDG_DATA_HOME:-}" in
			/*) printf '%s/pancode-install\n' "$XDG_DATA_HOME" ;;
			*) printf '%s/.local/share/pancode-install\n' "$HOME" ;;
		esac
	fi
}

# Lock owner identity: a stable machine id plus the pid namespace, so a pid
# recorded by another machine on a shared filesystem, or by another container
# on this one, is never judged against this host's process table (#436). The
# host name is only a fallback: macOS renames itself per network (Mac.local,
# Mac.lan) and would read its own old lock as foreign forever.
install_lock_host() {
	id=""
	for file in /etc/machine-id /var/lib/dbus/machine-id; do
		if [ -z "$id" ] && [ -r "$file" ]; then id="$(tr -d ' \n' <"$file" 2>/dev/null || true)"; fi
	done
	if [ -z "$id" ] && have ioreg; then
		id="$(ioreg -rd1 -c IOPlatformExpertDevice 2>/dev/null | awk -F'"' '/IOPlatformUUID/ { print $4; exit }')"
	fi
	[ -n "$id" ] || id="$(uname -n 2>/dev/null || hostname 2>/dev/null || true)"
	printf '%s' "$id"
	if [ -r /proc/self/ns/pid ]; then printf '/%s' "$(readlink /proc/self/ns/pid 2>/dev/null || true)"; fi
}

# True only when pid $1 is provably absent here. kill -0 also fails with EPERM
# for another user's live process, so a failure is confirmed against /proc,
# or ps where there is no /proc.
install_pid_gone() {
	case "$1" in '' | *[!0-9]*) return 1 ;; esac
	kill -0 "$1" 2>/dev/null && return 1
	if [ -d /proc/self ]; then
		[ ! -d "/proc/$1" ]
	else
		! ps -p "$1" >/dev/null 2>&1
	fi
}

# A SIGKILLed installer skips its EXIT trap and leaves the lock and its staging
# prefixes behind, failing every later run until someone deletes the lock by
# hand (#436). Reclaim only a lock written by this host whose pid is provably
# gone and whose age exceeds 10 minutes; a foreign or unlabelled owner is never
# adjudicated. Ownership moves by renaming the owner's pid file: one rename
# wins, and the lock directory never disappears, so no concurrent reclaimer or
# fresh acquirer can slip in between.
reclaim_stale_install_lock() {
	lock="$install_root/.install-lock"
	owner_pid="$(cat "$lock/pid" 2>/dev/null || true)"
	owner_host="$(cat "$lock/host" 2>/dev/null || true)"
	[ -n "$owner_host" ] && [ "$owner_host" = "$(install_lock_host)" ] || return 1
	install_pid_gone "$owner_pid" || return 1
	[ -n "$(find "$lock" -prune -mmin +10 2>/dev/null)" ] || return 1
	mv "$lock/pid" "$lock/pid.reclaim.$$" 2>/dev/null || return 1
	# A slower reclaimer that judged the same owner can reach here after the
	# winner wrote its own pid; it hands that file back and stands down.
	if [ "$(cat "$lock/pid.reclaim.$$" 2>/dev/null || true)" != "$owner_pid" ]; then
		mv "$lock/pid.reclaim.$$" "$lock/pid" 2>/dev/null || true
		return 1
	fi
	rm -f "$lock/pid.reclaim.$$"
	warn "reclaimed stale installation lock $lock (pid $owner_pid on $(cat "$lock/hostname" 2>/dev/null || echo "$owner_host"))"
	rm -rf "$install_root/versions/.staging.$owner_pid"
	return 0
}

parent_pid_of() {
	if [ -r "/proc/$1/status" ]; then
		awk '/^PPid:/ { print $2; exit }' "/proc/$1/status" 2>/dev/null
	else
		ps -o ppid= -p "$1" 2>/dev/null | tr -d ' \t\r\n'
	fi
}

# True when $install_root/.install-lock is held by a live ancestor of this shell
# on this host and pid namespace. Older installers (such as 0.9.8) hold the lock
# across `pancode upgrade --post-install`, which invokes this script with
# --panterm-only; inheriting the lock only from a verified ancestor keeps
# genuinely concurrent installs locked out.
install_lock_held_by_ancestor() {
	lock="$install_root/.install-lock"
	owner_pid="$(cat "$lock/pid" 2>/dev/null || true)"
	owner_host="$(cat "$lock/host" 2>/dev/null || true)"
	[ -n "$owner_host" ] && [ "$owner_host" = "$(install_lock_host)" ] || return 1
	case "$owner_pid" in '' | *[!0-9]*) return 1 ;; esac
	[ "$owner_pid" -ge 1 ] 2>/dev/null || return 1
	cur="$$"
	hops=0
	while [ "$hops" -lt 32 ]; do
		ppid="$(parent_pid_of "$cur" || true)"
		case "$ppid" in '' | *[!0-9]*) return 1 ;; esac
		[ "$ppid" = "$owner_pid" ] && return 0
		if [ "$ppid" -le 1 ] || [ "$ppid" = "$cur" ]; then return 1; fi
		cur="$ppid"
		hops=$((hops + 1))
	done
	return 1
}

acquire_install_lock() {
	check_writable_dir "install dir" "$install_root" "--install-dir"
	# The topmost directory this run creates; a run that ends with no installation removes it again.
	probe="$install_root"
	while [ ! -e "$probe" ]; do
		created_top="$probe"
		probe="$(dirname "$probe")"
	done
	mkdir -p "$install_root"
	if mkdir "$install_root/.install-lock" 2>/dev/null || reclaim_stale_install_lock; then
		lock_owned=1
		install_lock_host >"$install_root/.install-lock/host"
		(uname -n 2>/dev/null || hostname 2>/dev/null || true) >"$install_root/.install-lock/hostname"
		printf '%s\n' "$$" >"$install_root/.install-lock/pid"
		touch "$install_root/.install-lock"
	elif [ "${panterm_only:-0}" = 1 ] && install_lock_held_by_ancestor; then
		lock_owned=0
	else
		# Only a lock directory that is there is another run's; any other mkdir failure is ours to report.
		[ -d "$install_root/.install-lock" ] || fail "cannot create $install_root/.install-lock: $(mkdir "$install_root/.install-lock" 2>&1 | sed 's/^mkdir: //')"
		# Exit 75 (EX_TEMPFAIL), not 1: a held lock is another run in progress
		# or a recent crash, so a background update retries later instead of
		# recording a failure (#436).
		printf '[install] error: %s\n' "installation locked at $install_root/.install-lock by pid $(cat "$install_root/.install-lock/pid" 2>/dev/null || echo '?') on $(cat "$install_root/.install-lock/hostname" 2>/dev/null || cat "$install_root/.install-lock/host" 2>/dev/null || echo 'an unrecorded host'). If that process has exited, remove only that lock directory and retry." >&2
		exit 75
	fi
	trap cleanup EXIT
	trap 'exit 130' INT
	trap 'exit 143' TERM
	# A background update belongs to the session that started it. If that
	# session is SIGKILLed nothing signals this shell, so a watchdog turns the
	# parent's exit into our TERM and cleanup removes the lock and staging
	# instead of finishing an install nobody is waiting for (#436).
	if [ "${PANCODE_BACKGROUND_UPDATE:-}" = 1 ]; then
		session_pid=$PPID
		installer_pid=$$
		# It also stops when this shell is gone, so a later reuse of our pid is
		# never sent a TERM meant for us.
		(while kill -0 "$session_pid" 2>/dev/null; do kill -0 "$installer_pid" 2>/dev/null || exit 0; sleep 1; done; kill -TERM "$installer_pid" 2>/dev/null) </dev/null >/dev/null 2>&1 &
		watchdog_pid=$!
	fi
}

do_rollback() {
	[ -f "$install_root/install.json" ] || fail "no installer manifest at $install_root/install.json; nothing to roll back"
	node_path="$(manifest_field node)"
	current="$(manifest_field current)"
	helper="$current/lib/node_modules/pancode/scripts/native-install.cjs"
	[ -f "$helper" ] || fail "the active install at $current is incomplete; rerun the installer"
	previous="$(manifest_field previous)"
	previous_version="$("$node_path" -e 'process.stdout.write(require(process.argv[1]).version)' "$previous/lib/node_modules/pancode/package.json" 2>/dev/null)" || fail "no complete previous install"
	active_version="$("$node_path" -e 'process.stdout.write(require(process.argv[1]).version)' "$current/lib/node_modules/pancode/package.json" 2>/dev/null)" || active_version="unknown"
	check_writable_dir "install dir" "$install_root" "--install-dir"
	check_writable_dir "bin dir" "$bin_dir" "--bin-dir"
	if [ "$dry_run" = 1 ]; then
		log "would roll back $install_root from $active_version (versions/${current##*/}) to $previous_version (versions/${previous##*/})"
		return 0
	fi
	acquire_install_lock
	"$node_path" "$helper" rollback "$install_root" </dev/null
}

# Release the lock and temp workspace once installation finishes so launching
# PanCode interactively at the end never holds the install lock open.
release_install_lock() {
	[ -z "${work:-}" ] || { rm -rf "$work"; work=""; }
	[ "${lock_owned:-0}" != 1 ] || { rm -rf "$install_root/.install-lock"; lock_owned=0; }
}

cleanup() {
	if [ -n "${watchdog_pid:-}" ]; then kill "$watchdog_pid" 2>/dev/null || true; fi
	if [ -n "${unpack_pid:-}" ]; then
		kill -KILL "$unpack_pid" 2>/dev/null || true
		wait "$unpack_pid" 2>/dev/null || true
	fi
	if [ -n "${work:-}" ]; then rm -rf "$work"; fi
	if [ -n "${install_root:-}" ]; then rm -rf "$install_root/versions/.staging.$$"; fi
	# A run that ends with no installation takes back only what it created, while it still holds the lock; rmdir
	# never takes a directory that holds anything, so an existing root or a kept version stays as it was.
	unclaimed=0
	if [ "${lock_owned:-0}" = 1 ] && [ ! -f "$install_root/install.json" ]; then
		unclaimed=1
		if [ "${created_versions:-0}" = 1 ]; then rmdir "$install_root/versions" 2>/dev/null || true; fi
		if [ "${created_owner:-0}" = 1 ]; then rm -f "$install_root/.installer-owner"; fi
	fi
	if [ "${lock_owned:-0}" = 1 ]; then rm -rf "$install_root/.install-lock"; fi
	if [ "$unclaimed" = 1 ] && [ -n "${created_top:-}" ]; then
		dir="$install_root"
		while rmdir "$dir" 2>/dev/null && [ "$dir" != "$created_top" ]; do dir="$(dirname "$dir")"; done
	fi
	return 0
}

main() {
	version_spec="${PANCODE_VERSION:-}"
	channel="${PANCODE_CHANNEL:-latest}"
	bundle_arg="${PANCODE_BUNDLE:-}"
	install_root_arg=""
	bin_dir_arg="${PANCODE_BIN_DIR:-${HOME:-}/.local/bin}"
	include_claude_sdk=0
	modify_path="${PANCODE_MODIFY_PATH:-auto}"
	auto_update="${PANCODE_AUTO_UPDATE:-preserve}"
	lock_owned=0
	rollback=0
	panterm_only=0
	leave_prerelease=0
	post_install=1
	install_gui="${PANCODE_INSTALL_GUI:-ask}"
	gui_ready=0
	gui_windows=0
	assume_yes=0
	force=0
	dry_run=0
	work=""

	while [ $# -gt 0 ]; do
		case "$1" in
			--version | --channel | --bundle | --install-dir | --bin-dir)
				[ $# -ge 2 ] || fail "$1 needs a value"
				case "$1" in
					--version) version_spec="$2" ;;
					--channel) channel="$2" ;;
					--bundle) bundle_arg="$2" ;;
					--install-dir) install_root_arg="$2" ;;
					--bin-dir) bin_dir_arg="$2" ;;
				esac
				shift
				;;
			--version=*) version_spec="${1#--version=}" ;;
			--channel=*) channel="${1#--channel=}" ;;
			--bundle=*) bundle_arg="${1#--bundle=}" ;;
			--install-dir=*) install_root_arg="${1#--install-dir=}" ;;
			--bin-dir=*) bin_dir_arg="${1#--bin-dir=}" ;;
			--include-claude-sdk) include_claude_sdk=1 ;;
			--modify-path) modify_path=1 ;;
			--no-modify-path) modify_path=0 ;;
			--no-auto-update) auto_update=0 ;;
			--auto-update) auto_update=1 ;;
			--rollback) rollback=1 ;;
			--panterm-only) panterm_only=1 ;;
			--leave-prerelease) leave_prerelease=1 ;;
			--no-post-install) post_install=0 ;;
			--gui) install_gui=1 ;;
			--no-gui) install_gui=0 ;;
			--yes | -y) assume_yes=1 ;;
			--force | -f) force=1 ;;
			--dry-run) dry_run=1 ;;
			--help | -h)
				usage
				exit 0
				;;
			*) fail "unknown option: $1 (see --help)" ;;
		esac
		shift
	done

	case "$channel" in
		latest | beta) ;;
		*) fail "--channel must be latest or beta, got '$channel'" ;;
	esac
	case "$install_gui" in
		0 | 1 | ask) ;;
		*) fail "PANCODE_INSTALL_GUI must be 1 or 0, got '$install_gui'" ;;
	esac
	case "$modify_path" in
		0 | 1 | auto) ;;
		*) fail "PANCODE_MODIFY_PATH must be 1 or 0, got '$modify_path'" ;;
	esac
	if [ -n "$version_spec" ]; then
		version="$(validate_version "$version_spec")"
	else
		version="$channel"
	fi
	case "$version" in latest | beta) channel="$version" ;; esac
	if [ "$leave_prerelease" = 1 ] && [ "$version" != latest ]; then
		fail "--leave-prerelease only moves to the latest channel, not $version"
	fi
	if [ -n "$bundle_arg" ] && [ "$include_claude_sdk" = 1 ]; then
		fail "--include-claude-sdk installs the Claude Agent SDK from npm, and a --bundle install makes no network call; install without it, then run 'pancode programs install claude-sdk' when online"
	fi
	mirror="${PANCODE_RELEASE_MIRROR:-}"
	mirror="${mirror%/}"
	release_base="${mirror:-$RELEASE_BASE}"
	channel_base="${mirror:+$mirror/channel}"
	channel_base="${channel_base:-$CHANNEL_BASE}"

	refuse_sudo
	[ -n "${HOME:-}" ] || fail "HOME is not set"
	[ -n "$install_root_arg" ] || install_root_arg="$(default_install_root)"
	install_root="$(absolute_path "$(expand_tilde "$install_root_arg")")"
	install_root="${install_root%/}"
	bin_dir="$(absolute_path "$(expand_tilde "$bin_dir_arg")")"
	bin_dir="${bin_dir%/}"
	launcher="$bin_dir/pancode"
	check_plain_path "install dir" "$install_root"
	check_plain_path "bin dir" "$bin_dir"

	if [ "$rollback" = 1 ]; then
		do_rollback
		return 0
	fi

	detect_platform
	select_target
	plan_panterm
	if [ "$panterm_only" = 1 ]; then
		if [ "$panterm_mode" = none ]; then
			return 0
		fi
		[ -f "$install_root/install.json" ] || fail "no installer manifest at $install_root/install.json"
		node_bin="$(manifest_field node)"
		[ -x "$node_bin" ] || fail "the active install at $install_root is incomplete"
		case "$release_base" in
			file://*) ;;
			*) pick_downloader ;;
		esac
		acquire_install_lock
		work="$(mktemp -d "$install_root/.work.XXXXXX")" || fail "could not create a work directory under $install_root"
		case "$version" in
			latest | beta) resolved="$(resolve_channel "$version")" ;;
			*) resolved="$version" ;;
		esac
		download "$release_base/v$resolved/SHA256SUMS" "$work/SHA256SUMS" || {
			why="$(download_failure)"
			fail "could not read $release_base/v$resolved/SHA256SUMS${why:+ ($why)}"
		}
		fetch_panterm
		install_panterm
		add_panterm_folder_report
		release_install_lock
		return 0
	fi
	bundle_file=""
	if [ -n "$bundle_arg" ]; then
		bundle_file="$(absolute_path "$(expand_tilde "$bundle_arg")")"
		[ -f "$bundle_file" ] || fail "--bundle $bundle_file does not exist"
		source_label="$bundle_file"
	else
		source_label="PanCode $version for $target from $release_base"
	fi

	log "platform:     $os-$arch${libc:+ ($libc${glibc:+ $glibc})}"
	log "bundle:       $source_label"
	log "install root: $install_root"
	log "launcher:     $launcher"

	if [ "$dry_run" = 1 ]; then
		log "would unpack the bundle into $install_root/versions/<version>"
		log "would write $launcher and $install_root/install.json, then run: $launcher upgrade --post-install"
		if [ "$panterm_mode" = none ]; then
			log "PanCode will open in your terminal"
		elif should_modify_path; then
			pt_rcs="$(panterm_folder_rc_files | tr '\n' ' ' | sed 's/ *$//')"
			[ -z "$pt_rcs" ] || log "would add the PanCode window prompt hook to $pt_rcs"
		fi
		# The same prefix checks as a real run, so a dry run that passes names no blocker the install then hits.
		check_writable_dir "install dir" "$install_root" "--install-dir or PANCODE_INSTALL_DIR"
		check_writable_dir "bin dir" "$bin_dir" "--bin-dir or PANCODE_BIN_DIR"
		check_existing_launcher
		warn_about_shadowing_pancode
		report_path
		ok "dry run complete; nothing was downloaded or changed"
		return 0
	fi

	have tar || fail "tar was not found; it is needed to unpack the bundle"
	have gzip || fail "gzip was not found; it is needed to unpack the bundle"
	# A local bundle and a file:// mirror are read with cp.
	case "${bundle_file:+local}$release_base" in
		local* | file://*) ;;
		*) pick_downloader ;;
	esac
	check_writable_dir "install dir" "$install_root" "--install-dir or PANCODE_INSTALL_DIR"
	check_writable_dir "bin dir" "$bin_dir" "--bin-dir or PANCODE_BIN_DIR"
	check_existing_launcher
	acquire_install_lock
	if [ ! -f "$install_root/install.json" ] && [ ! -f "$install_root/.installer-owner" ]; then
		[ ! -e "$install_root/versions" ] || fail "refusing to claim an existing versions directory without installer ownership"
	fi
	if [ -f "$install_root/install.json" ] && ! grep -Eq '"schema": *3[,}]?$' "$install_root/install.json"; then
		fail "$install_root holds an installation this installer cannot read. Remove that directory (your settings and sessions live elsewhere and stay), or choose another --install-dir, then rerun."
	fi
	[ -e "$install_root/.installer-owner" ] || created_owner=1
	printf '%s\n' "$MANIFEST_KIND" >"$install_root/.installer-owner"
	[ -e "$install_root/versions" ] || created_versions=1
	mkdir -p "$install_root/versions" || fail "could not create $install_root"
	available="$(free_kb "$install_root")"
	case "$available" in
		'' | *[!0-9]*) ;;
		*)
			if [ "$available" -lt "$MIN_FREE_KB" ]; then
				fail "only $((available / 1024)) MB free under $install_root; PanCode needs about $((MIN_FREE_KB / 1024)) MB. Free space, or choose --install-dir on a larger filesystem."
			fi
			;;
	esac
	work="$(mktemp -d "$install_root/.work.XXXXXX")" || fail "could not create a work directory under $install_root"

	if [ -z "$bundle_file" ]; then
		case "$version" in
			latest | beta)
				resolved="$(resolve_channel "$version")"
				guard_downgrade "$resolved"
				log "resolved $channel to $resolved"
				;;
			*) resolved="$version" ;;
		esac
		fetch_bundle "$resolved"
	fi
	fetch_panterm

	# Each version prefix records the digest of the bundle it came from, so reinstalling that bundle
	# activates the prefix again instead of unpacking a second copy beside it.
	bundle_digest=""
	if have sha256sum || have shasum || have openssl; then bundle_digest="$(sha256_of "$bundle_file")"; fi
	final_prefix=""
	reused=0
	if [ -n "$bundle_digest" ]; then
		for kept in "$install_root"/versions/*; do
			[ "$(cat "$kept/$BUNDLE_DIGEST_MARK" 2>/dev/null)" = "$bundle_digest" ] || continue
			# A copy missing any part it needs is left alone and the bundle unpacks beside it.
			[ ! -e "$kept/$FAILED_CANDIDATE_MARK" ] && [ -f "$kept/lib/node_modules/pancode/dist/cli/index.js" ] &&
				[ -f "$kept/lib/node_modules/pancode/scripts/native-install.cjs" ] || continue
			# Its Node must run and its package must be the one this archive holds, name and version.
			kept_version="$(tar -xzOf "$bundle_file" ./lib/node_modules/pancode/package.json </dev/null 2>/dev/null |
				"$kept/bin/node" -e 'const a=JSON.parse(require("fs").readFileSync(0,"utf8")),p=require(process.argv[1]);if(p.name!==process.argv[2]||a.name!==p.name||a.version!==p.version)process.exit(1);process.stdout.write(p.version)' "$kept/lib/node_modules/pancode/package.json" "$NPM_PACKAGE" 2>/dev/null)" || continue
			# The bundle's helper runs the check activation runs; a copy that fails it is left as it is.
			"$kept/bin/node" "$kept/lib/node_modules/pancode/scripts/native-install.cjs" probe "$kept" </dev/null >/dev/null 2>&1 || continue
			final_prefix="$kept"
			installed_version="$kept_version"
			reused=1
			break
		done
	fi
	if [ "$reused" = 1 ]; then
		node_bin="$final_prefix/bin/node"
		log "this bundle is already unpacked at versions/${final_prefix##*/}; using it"
	else
		# Active sessions may still lazily read any prior version.
		staging="$install_root/versions/.staging.$$"
		rm -rf "$staging"
		mkdir -p "$staging"
		# tar runs as a waited background child: a shell defers its INT/TERM trap
		# until a foreground child exits, so a quitting session's installer would
		# outlive it. `wait` returns at once on a trapped signal and cleanup kills
		# tar before removing staging (#436). stdin is closed because under
		# `curl | sh` it carries the rest of this script.
		tar -xzf "$bundle_file" -C "$staging" </dev/null &
		unpack_pid=$!
		unpack_status=0
		wait "$unpack_pid" || unpack_status=$?
		unpack_pid=""
		[ "$unpack_status" = 0 ] || fail "could not unpack $bundle_file under $install_root (a full disk, or not a PanCode bundle)"
		node_bin="$staging/bin/node"
		pkg_dir="$staging/lib/node_modules/pancode"
		[ -x "$node_bin" ] && [ -f "$pkg_dir/package.json" ] || fail "$bundle_file is not a PanCode bundle for Linux or macOS"
		check_node_runs
		installed_version="$("$node_bin" -e 'const p=require(process.argv[1]);if(p.name!==process.argv[2])process.exit(1);process.stdout.write(p.version)' "$pkg_dir/package.json" "$NPM_PACKAGE" 2>/dev/null)" ||
			fail "$bundle_file does not hold the $NPM_PACKAGE package"
		final_prefix="$install_root/versions/$installed_version"
		if [ -e "$final_prefix" ]; then final_prefix="$final_prefix-$(date -u +%Y%m%d%H%M%S)-$$"; fi
		mv "$staging" "$final_prefix"
		[ -z "$bundle_digest" ] || printf '%s\n' "$bundle_digest" >"$final_prefix/$BUNDLE_DIGEST_MARK"
		node_bin="$final_prefix/bin/node"
	fi
	entry="$final_prefix/lib/node_modules/pancode/dist/cli/index.js"
	[ -f "$entry" ] || fail "the bundle has no dist/cli/index.js"
	if [ "$include_claude_sdk" = 1 ]; then
		"$node_bin" "$entry" programs install claude-sdk </dev/null || fail "Claude SDK provisioning failed; previous launcher remains active."
	fi
	ok "installed PanCode $installed_version"

	helper="$final_prefix/lib/node_modules/pancode/scripts/native-install.cjs"
	[ -f "$helper" ] || fail "the bundle has no lifecycle helper; previous install remains active"
	pin=""
	pin_source=version-flag
	case "$version_spec" in [0-9]* | v[0-9]*) pin="$installed_version" ;; esac
	if [ -n "$bundle_arg" ]; then
		pin="$installed_version"
		pin_source=bundle-file
	fi
	"$node_bin" "$helper" activate "$install_root" "$final_prefix" "$launcher" "$channel" "$pin" "$auto_update" "$post_install" "$pin_source" </dev/null || {
		# A reused prefix may be the active or previous version, which this run did not bring.
		[ "$reused" = 1 ] || : >"$final_prefix/$FAILED_CANDIDATE_MARK"
		active_version="$("$node_bin" -e 'process.stdout.write(require(process.argv[1]).version)' "$(manifest_field current)/lib/node_modules/pancode/package.json" 2>/dev/null)" || active_version=""
		if [ -n "$active_version" ] && ! version_ge "${installed_version%%-*}" "${active_version%%-*}"; then
			# An older version rejects keys a newer one wrote, and its own doctor --fix exits 1 and changes nothing.
			fail "candidate checks failed; previous install remains active. PanCode $installed_version is older than the active $active_version, and doctor --fix cannot make it read settings a newer version wrote, whatever the lines above advise. To use $installed_version, move the newer settings aside first."
		fi
		# The pancode on PATH is still the previous version, and a version that predates a repair reports nothing to fix.
		fail "candidate checks failed; previous install remains active. Repair with the new version itself, then rerun this installer: \"$node_bin\" \"$entry\" doctor --fix --yes"
	}
	install_panterm
	add_panterm_folder_report
	if [ "$post_install" = 1 ]; then
		# --no-gui reaches the post-install too, so it leaves an existing desktop setup and its shortcut alone (F-C17).
		# A bundle install makes no network call, so the post-install restores no SDK component from npm (PANCODE_BUNDLE).
		# bundle_file is set by an online download too, so only --bundle or PANCODE_BUNDLE sets it here.
		PANCODE_BUNDLE="${bundle_arg:+$bundle_file}" PANCODE_INSTALL_GUI="$install_gui" "$node_bin" "$entry" upgrade --post-install </dev/null || fail "PanCode is installed, but local initialization needs attention; run: $launcher upgrade --post-install. Previous binary remains available via --rollback."
	fi
	offer_gui
	warn_about_shadowing_pancode
	release_install_lock
	finish_install
}

# A group runs only once its closing brace arrived, so a truncated download runs nothing.
{ main "$@"; }
