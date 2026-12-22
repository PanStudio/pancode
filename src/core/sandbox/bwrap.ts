// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { isSameOrDescendant, isStrictDescendant } from "../path-containment.js";
import { EGRESS_SETUP_SANDBOX_PATH, egressSetupArgv } from "./egress/setup.js";
import type { SandboxCommand, SandboxInvocation, SandboxInvocationSpec, SandboxMaskedPath } from "./types.js";

export const DEFAULT_BWRAP_PATH = "/usr/bin/bwrap";

/** The private /tmp mount point; anything the run must read under it is re-exposed. */
const SANDBOX_TMP = "/tmp";

/**
 * The descriptor the seccomp program travels on. It sits above stdio and
 * the Node IPC channel an extension runtime child holds on descriptor 3, and
 * stays a single digit because a POSIX shell redirects only 0 through 9.
 */
const SECCOMP_FILTER_FD = 9;

/** A `seccompFilter` that reads the program from the launch's stdin, so probing support writes no file. */
export const SECCOMP_FILTER_STDIN = "-";

/** The descriptor bwrap writes its JSON status records on under the retrying launcher. */
const STATUS_FD = 8;

/** Where the retrying launcher keeps the caller's stdout while the first attempt's status is read. */
const STDOUT_FD = 7;

/** The caller's stderr under the retrying launcher, which the command takes back as its own stderr inside the sandbox. */
const STDERR_FD = 6;

/**
 * Runs inside the sandbox in the command's place and execs it, so its pid and process group stay the command's: the
 * command writes stderr straight to the caller while bwrap's own stderr goes to the launcher.
 */
const STDERR_HANDOFF = `exec 2>&${STDERR_FD} ${STDERR_FD}>&-; exec "$@"`;

/** The shell argv both exec seams hand the sandbox for a bash command string. */
export function sandboxCommandArgv(command: SandboxCommand): string[] {
	return "argv" in command ? [...command.argv] : ["/bin/bash", "-o", "pipefail", "-c", command.shell];
}

/** Bind sources and targets are the same path; a trailing slash only marks a subtree. */
function bindPath(entry: string): string {
	const trimmed = entry.length > 1 ? entry.replace(/\/+$/u, "") : entry;
	return trimmed.length === 0 ? "/" : trimmed;
}

function uniquePaths(entries: ReadonlyArray<string> | undefined): string[] {
	return [...new Set((entries ?? []).map(bindPath))];
}

/**
 * Whether a read-only path or a mask sits where a read restriction already hides it: under a hidden directory and
 * outside every root that shows back. Binding it would show it again; masking it would create its name.
 */
function restrictionVisibility(
	spec: SandboxInvocationSpec,
	hidden: ReadonlyArray<string>,
): { unseen: (entry: string) => boolean; maskKept: (mask: SandboxMaskedPath) => boolean } {
	if (hidden.length === 0) return { unseen: () => false, maskKept: () => true };
	const shown = uniquePaths([
		spec.cwd,
		...(spec.readRestriction?.exposed ?? []),
		...spec.writableRoots,
		...(spec.gitWritablePaths ?? []),
		...(spec.readableRoots ?? []),
	]);
	const linkPaths = uniquePaths((spec.readRestriction?.links ?? []).map((link) => link.path));
	const underHidden = (target: string) => hidden.some((dir) => isSameOrDescendant(target, dir));
	const unseen = (entry: string) => {
		const target = bindPath(entry);
		return underHidden(target) && !shown.some((root) => isSameOrDescendant(target, root));
	};
	const maskKept = (mask: SandboxMaskedPath) => {
		const target = bindPath(mask.path);
		if (!underHidden(target)) return true;
		// A directory mask that shows subtrees back stays, since they are PanCode's own paths the command needs.
		if (mask.kind === "directory" && (mask.reveal ?? []).length > 0) return true;
		// A writable private scratch mount (such as ~/.cache for workers and host verification) stays even when
		// $HOME is hidden under listed homeReads.
		if (mask.kind === "directory" && mask.createIfAbsent === true && mask.readOnly !== true) return true;
		if (shown.some((root) => isSameOrDescendant(target, root))) return true;
		// A listed subpath or symlink inside a masked directory (such as ~/.ssh/id_rsa under ~/.ssh) still needs
		// the directory mask to shadow it.
		if (
			mask.kind === "directory" &&
			(shown.some((root) => isStrictDescendant(root, target)) ||
				linkPaths.some((link) => isSameOrDescendant(link, target)))
		)
			return true;
		return false;
	};
	return { unseen, maskKept };
}

/**
 * Pure bubblewrap argv for one sandboxed command. Mount order is the policy:
 * later mounts shadow earlier ones, so the sequence is read-only root, fresh
 * /dev, /proc and private /tmp (unless `privateTmp` is false), then any read
 * restriction, then writable roots, then read-only re-protection inside them,
 * then the Git metadata the run may write, then masks over secrets, each
 * directory mask followed by the subtrees it reveals. A read restriction hides
 * its directories under empty tmpfs mounts and binds back what it shows, so
 * every later bind shadows it; the hidden directories are remounted read-only
 * last, so nothing a command writes there lands anywhere.
 *
 * `-try` binds skip a missing source instead of failing the whole command, so
 * a write root that does not exist yet stays unwritable rather than breaking
 * every call. Masks must name existing paths: bwrap cannot create a mount
 * point on the read-only root, and the impure caller filters them.
 *
 * The process keeps the operator's uid inside an unprivileged user namespace
 * (no `--uid 0`), with every capability dropped by bwrap's default.
 */
export function buildBwrapInvocation(
	spec: SandboxInvocationSpec,
	bwrapPath: string = DEFAULT_BWRAP_PATH,
	pdeathsigHelper: string | null = null,
): SandboxInvocation {
	const args: string[] = ["--die-with-parent", "--new-session", "--unshare-pid", "--unshare-ipc", "--unshare-uts"];
	if (!spec.network) args.push("--unshare-net");
	args.push("--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc");
	const tmpSource = spec.tmpBind !== undefined ? bindPath(spec.tmpBind) : undefined;
	const aliasUnderTmp = (entry: string): string | null => {
		if (tmpSource === undefined) return null;
		const normalized = bindPath(entry);
		return isStrictDescendant(normalized, tmpSource) ? `${SANDBOX_TMP}${normalized.slice(tmpSource.length)}` : null;
	};
	if (tmpSource !== undefined) {
		args.push("--bind", tmpSource, SANDBOX_TMP);
		const readable = uniquePaths([spec.cwd, ...(spec.readableRoots ?? [])]);
		for (const entry of readable) {
			if (isStrictDescendant(entry, SANDBOX_TMP)) args.push("--ro-bind-try", entry, entry);
		}
	} else if (spec.privateTmp !== false) {
		args.push("--tmpfs", SANDBOX_TMP);
		const readable = uniquePaths([spec.cwd, ...(spec.readableRoots ?? [])]);
		for (const entry of readable) {
			if (isStrictDescendant(entry, SANDBOX_TMP)) args.push("--ro-bind-try", entry, entry);
		}
	}
	const writableRoots = uniquePaths(spec.writableRoots).filter(
		(entry) => tmpSource === undefined || entry !== SANDBOX_TMP,
	);
	const rebindsHostTmp = [
		...writableRoots,
		...uniquePaths(spec.readOnlyPaths),
		...uniquePaths(spec.gitWritablePaths),
		...uniquePaths(spec.readRestriction?.exposed),
	].some((root) => isSameOrDescendant(SANDBOX_TMP, root));
	const tmpReplaced = (tmpSource !== undefined || spec.privateTmp !== false) && !rebindsHostTmp;
	const tmpBoundRoots = !tmpReplaced
		? []
		: uniquePaths([
				spec.cwd,
				...(spec.readableRoots ?? []),
				...(spec.readRestriction?.exposed ?? []),
				...writableRoots,
				...(spec.gitWritablePaths ?? []),
			]).filter((entry) => isStrictDescendant(entry, SANDBOX_TMP));
	// When /tmp is replaced by a private tmpfs or a scratch tmpBind and nothing later re-exposes host /tmp,
	// host /tmp/... protections outside any explicitly bound /tmp/... root must not bind over the replacement
	// (a bind or tmpfs onto tmpSource creates a host mountpoint such as <scratch>/.git).
	const shadowedHostTmp = (entry: string): boolean =>
		tmpReplaced &&
		isStrictDescendant(entry, SANDBOX_TMP) &&
		!tmpBoundRoots.some((root) => isSameOrDescendant(entry, root));
	// A directory strictly inside a whole-directory mask that sits outside the hidden trees (such as /mnt/wslg/distro
	// under WSL2's /mnt/wslg) would be buried by that mask and its read-only remount would find no mount point.
	// An equal-path mask (such as a second mount of / that aliases both secrets and home) stays in `hidden` instead
	// so the two do not cancel each other out. A hidden dir strictly under a replaced /tmp with no bound or linked
	// descendant is already absent from the replacement and needs no --tmpfs mountpoint on it.
	const rawHidden = uniquePaths(spec.readRestriction?.hidden);
	const topHidden = rawHidden.filter((dir) => !rawHidden.some((other) => isStrictDescendant(dir, other)));
	const blanket = spec.maskedPaths.filter((mask) => mask.kind === "directory" && (mask.reveal ?? []).length === 0);
	const hidden = topHidden.filter(
		(dir) =>
			(!shadowedHostTmp(dir) ||
				tmpBoundRoots.some((root) => isStrictDescendant(root, dir)) ||
				(spec.readRestriction?.links ?? []).some((link) => isSameOrDescendant(bindPath(link.path), dir))) &&
			!blanket.some((mask) => {
				const maskPath = bindPath(mask.path);
				return isStrictDescendant(dir, maskPath) && !topHidden.some((other) => isSameOrDescendant(maskPath, other));
			}),
	);
	for (const dir of hidden) args.push("--tmpfs", dir);
	for (const entry of uniquePaths(spec.readRestriction?.exposed)) args.push("--ro-bind-try", entry, entry);
	for (const link of spec.readRestriction?.links ?? []) args.push("--symlink", link.target, bindPath(link.path));
	const { unseen, maskKept } = restrictionVisibility(spec, hidden);
	const readOnlyPaths = uniquePaths(spec.readOnlyPaths).filter((entry) => !shadowedHostTmp(entry));
	// A read-only parent checkout (such as a dependency root) that strictly contains a writable task
	// worktree must bind BEFORE the writable root so it does not shadow the worktree read-only —
	// EXCEPT when another writable root (such as TMPDIR or HOME) contains that read-only path itself
	// (e.g. PanCode's cache dir under TMPDIR containing sandbox-cache): in that case the read-only path
	// must bind AFTER the outer writable root, and any nested late-writable subtree (sandbox-cache)
	// re-binds through gitWritablePaths afterwards.
	const isAncestorReadOnly = (entry: string): boolean =>
		writableRoots.some((root) => isStrictDescendant(root, entry)) &&
		!writableRoots.some((root) => !isSameOrDescendant(root, entry) && isStrictDescendant(entry, root));
	const ancestorReadOnly = readOnlyPaths.filter(isAncestorReadOnly);
	const innerReadOnly = readOnlyPaths.filter((entry) => !isAncestorReadOnly(entry));
	for (const entry of ancestorReadOnly) {
		if (!unseen(entry)) args.push("--ro-bind-try", entry, entry);
		const aliased = aliasUnderTmp(entry);
		if (aliased !== null) args.push("--ro-bind-try", entry, aliased);
	}
	for (const entry of writableRoots) {
		args.push("--bind-try", entry, entry);
		const aliased = aliasUnderTmp(entry);
		if (aliased !== null && ancestorReadOnly.some((parent) => isStrictDescendant(entry, parent))) {
			args.push("--bind-try", entry, aliased);
		}
	}
	for (const entry of innerReadOnly) {
		if (!unseen(entry)) args.push("--ro-bind-try", entry, entry);
		const aliased = aliasUnderTmp(entry);
		if (aliased !== null) args.push("--ro-bind-try", entry, aliased);
	}
	const lateWritable = uniquePaths(spec.gitWritablePaths);
	for (const entry of lateWritable) {
		args.push("--bind-try", entry, entry);
		const aliased = aliasUnderTmp(entry);
		if (aliased !== null) args.push("--bind-try", entry, aliased);
	}
	// What is read-only inside a late writable directory, such as a scratch checkout's `.git` file, stays read-only.
	for (const entry of innerReadOnly) {
		if (!lateWritable.some((root) => isStrictDescendant(entry, root))) continue;
		args.push("--ro-bind-try", entry, entry);
		const aliased = aliasUnderTmp(entry);
		if (aliased !== null) args.push("--ro-bind-try", entry, aliased);
	}
	const vanishableSpans: string[] = [];
	const pushMask = (mask: SandboxMaskedPath, targetPath: string): void => {
		const vanishable = mask.createIfAbsent !== true && (mask.reveal ?? []).length === 0;
		// Positional index in `[bwrapPath, ...args]` after `filter` and `opt` are shifted off.
		const start = args.length + 2;
		if (mask.kind === "directory") {
			args.push("--tmpfs", targetPath);
			for (const entry of mask.reveal ?? []) {
				const revealTarget =
					targetPath === bindPath(mask.path)
						? bindPath(entry.target)
						: (aliasUnderTmp(entry.target) ?? bindPath(entry.target));
				args.push(entry.writable ? "--bind-try" : "--ro-bind-try", entry.source, revealTarget);
			}
			if (mask.readOnly === true) args.push("--remount-ro", targetPath);
			if (vanishable) vanishableSpans.push(`${start}:${mask.readOnly === true ? 4 : 2}`);
		} else {
			args.push("--ro-bind-try", "/dev/null", targetPath);
			if (vanishable) vanishableSpans.push(`${start}:3`);
		}
	};
	for (const mask of spec.maskedPaths.filter(maskKept)) {
		const target = bindPath(mask.path);
		if (shadowedHostTmp(target)) continue;
		pushMask(mask, target);
		const aliased = aliasUnderTmp(target);
		if (aliased !== null) pushMask(mask, aliased);
	}
	for (const dir of hidden) args.push("--remount-ro", dir);
	const namespaceBridge = spec.egressBridge?.kind === "namespace" ? spec.egressBridge : undefined;
	if (spec.egressBridge !== undefined && namespaceBridge === undefined) {
		throw new Error("sandbox: bubblewrap supports only a namespace egress bridge");
	}
	// Last, so no mount shadows it: only the verified helper file, read-only, at a path every launch has.
	if (namespaceBridge !== undefined) args.push("--ro-bind", namespaceBridge.helper, EGRESS_SETUP_SANDBOX_PATH);
	for (const [key, value] of Object.entries(spec.setEnv ?? {})) args.push("--setenv", key, value);
	for (const key of spec.unsetEnv ?? []) args.push("--unsetenv", key);
	if (spec.seccompFilter !== undefined) args.push("--seccomp", String(SECCOMP_FILTER_FD));
	// Masks are mounts onto a host path, and a host program that removes or renames a file or directory while bwrap
	// sets up (or between a cached scan and launch) makes bwrap abort the launch. A stdin filter is read once, so that
	// launch, used only to probe, keeps the single attempt.
	const retry = spec.maskedPaths.length > 0 && spec.seccompFilter !== SECCOMP_FILTER_STDIN;
	if (retry) args.push("--json-status-fd", String(STATUS_FD));
	args.push("--chdir", spec.cwd, "--");
	if (retry) args.push("/bin/sh", "-c", STDERR_HANDOFF, "pancode-sandbox");
	if (namespaceBridge !== undefined) {
		if (spec.network) throw new Error("sandbox: an egress bridge needs an isolated network namespace");
		args.push(...egressSetupArgv(namespaceBridge, EGRESS_SETUP_SANDBOX_PATH));
	}
	args.push(...sandboxCommandArgv(spec.command));
	if (spec.seccompFilter === undefined && !retry) return { file: bwrapPath, args };
	// bwrap takes a seccomp program only as an open descriptor. A shell opens
	// the program file on it and execs bwrap in its own place, so every caller
	// keeps spawning one self-contained argv with its own stdio; bwrap reads
	// and closes the descriptor before the command starts.
	const fd = SECCOMP_FILTER_FD;
	const source =
		spec.seccompFilter === undefined
			? ""
			: spec.seccompFilter === SECCOMP_FILTER_STDIN
				? ` ${fd}<&0 0</dev/null`
				: ` ${fd}<"$filter"`;
	const armPdeathsig = retry && pdeathsigHelper !== null;
	return {
		file: "/bin/sh",
		args: [
			"-c",
			armPdeathsig ? PDEATHSIG_BOOTSTRAP : retry ? retryingLaunch(source) : `filter=$1; shift; exec "$@"${source}`,
			"pancode-sandbox",
			...(armPdeathsig ? [pdeathsigHelper, retryingLaunch(source)] : []),
			spec.seccompFilter ?? "",
			...(retry ? [vanishableSpans.join(" ")] : []),
			bwrapPath,
			...args,
		],
	};
}

/**
 * Arm PR_SET_PDEATHSIG(SIGKILL) on the retrying launcher shell itself before it spawns bwrap.
 * bwrap's own `--die-with-parent` watches its direct parent (this shell), not the launcher's parent:
 * without this, `kill -9` on the parent reparents the wrapper shell to init and orphans the
 * sandboxed command. `exec setpriv` preserves this process's PID and real parent (whether PanCode,
 * herdr, or a wrapper such as keyctl).
 */
const PDEATHSIG_BOOTSTRAP = [
	"sp=$1; script=$2; shift 2",
	'exec "$sp" --pdeathsig KILL /bin/sh -c "$script" pancode-sandbox "$@"',
].join("\n");

/**
 * The launcher script for a launch with masks. Before exec'ing bwrap, it drops
 * any vanishable mask (one that hides an existing host path rather than
 * `createIfAbsent`) whose target vanished on the host, using an O(N) fast check
 * that skips rebuilding `"$@"` when all targets still exist. The first attempt
 * runs bwrap exec'd in a command substitution, so it is always the shell's
 * direct child whatever /bin/sh is, and the payload's process groups sit one
 * level below the launcher, where signal.ts looks for them. The substitution
 * reads bwrap's status records and bwrap's own stderr; the command's stderr goes
 * straight to the caller (STDERR_HANDOFF). bwrap writes an `exit-code` record
 * whenever the command ran, whatever its exit. Only an exit 1 without one whose
 * message is a mask-mount race re-checks targets and runs the launch again,
 * once, in the shell's own place, dropping the first attempt's message; any
 * other outcome passes bwrap's stderr on and exits with bwrap's code.
 */
function retryingLaunch(source: string): string {
	return [
		"filter=$1; opt=$2; shift 2",
		"next_span() {",
		'	if [ -z "$pending" ]; then tp=""; return; fi',
		`	tp=\${pending%%:*}; rest=\${pending#*:}; tl=\${rest%% *}`,
		`	case $rest in *" "*) pending=\${rest#* } ;; *) pending="" ;; esac`,
		"}",
		"run_bwrap() {",
		"	mode=$1; shift",
		'	if [ -n "$opt" ]; then',
		"		missing=0; i=0; pending=$opt; next_span",
		"		target=$((tp + tl - 1))",
		'		for a in "$@"; do',
		"			i=$((i + 1))",
		'			if [ "$i" -eq "$target" ]; then',
		'				if [ ! -e "$a" ] && [ ! -L "$a" ]; then missing=1; break; fi',
		"				next_span",
		'				if [ -n "$tp" ]; then target=$((tp + tl - 1)); else break; fi',
		"			fi",
		"		done",
		'		if [ "$missing" -eq 1 ]; then',
		"			n=$#; i=1; pending=$opt; next_span",
		'			while [ "$i" -le "$n" ]; do',
		"				a=$1; shift",
		'				if [ -n "$tp" ] && [ "$i" -eq "$tp" ]; then',
		'					if [ "$tl" -eq 3 ]; then',
		"						b=$1; c=$2; shift 2; i=$((i + 2))",
		'						if [ -e "$c" ] || [ -L "$c" ]; then set -- "$@" "$a" "$b" "$c"; fi',
		'					elif [ "$tl" -eq 2 ]; then',
		"						b=$1; shift 1; i=$((i + 1))",
		'						if [ -e "$b" ] || [ -L "$b" ]; then set -- "$@" "$a" "$b"; fi',
		'					elif [ "$tl" -eq 4 ]; then',
		"						b=$1; c=$2; d=$3; shift 3; i=$((i + 3))",
		'						if [ -e "$d" ] || [ -L "$d" ]; then set -- "$@" "$a" "$b" "$c" "$d"; fi',
		"					fi",
		"					next_span",
		"				else",
		'					set -- "$@" "$a"',
		"				fi",
		"				i=$((i + 1))",
		"			done",
		"		fi",
		"	fi",
		'	if [ "$mode" = first ]; then',
		`		exec "$@" ${STATUS_FD}>&1 2>&1 1>&${STDOUT_FD} ${STDOUT_FD}>&-${source}`,
		"	else",
		`		exec "$@" ${STATUS_FD}>/dev/null ${STDOUT_FD}>&-${source}`,
		"	fi",
		"}",
		`exec ${STDOUT_FD}>&1 ${STDERR_FD}>&2`,
		'out=$(run_bwrap first "$@")',
		"code=$?",
		`case $out in *'"exit-code"'*) ;; *)`,
		`	[ "$code" -eq 1 ] && case $out in *"Can't bind mount /oldroot/dev/null on "*|*"Can't mount tmpfs on "*|*"Can't remount readonly on "*|*"Can't create file at "*|*"Can't mkdir "*)`,
		'		run_bwrap retry "$@" ;;',
		"	esac ;;",
		"esac",
		`printf '%s\\n' "$out" | while IFS= read -r line; do case $line in ''|'{ "'*) ;; *) printf '%s\\n' "$line" ;; esac; done >&2`,
		'exit "$code"',
	].join("\n");
}
