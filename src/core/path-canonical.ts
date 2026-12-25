// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { isIPv6, SocketAddress } from "node:net";
import { hostname, networkInterfaces, tmpdir } from "node:os";
import path from "node:path";

/** Linux MAXSYMLINKS. The kernel refuses a lookup that follows more links. */
const MAX_SYMLINK_HOPS = 40;
/** Windows follows this many. */
const WINDOWS_SYMLINK_HOPS = 63;

/** Windows accepts either separator in a raw path; POSIX allows `\` in a name. */
export const RAW_SEPARATORS = path.sep === "\\" ? /[\\/]/u : /\//u;

/**
 * The realpath and readlink answers of one admission, so several walks that
 * share ancestors inside it inspect each component once. Create one per call
 * and drop it when the call is decided: an operator may replace a link between
 * calls, and a memo that outlives the call would judge the next one against
 * the old link. Inside judgeByText every one is that judgement's own.
 */
export interface PathWalkMemo {
	/** Absolute path to its realpath, or null when realpath threw. */
	readonly realpath: Map<string, string | null>;
	/** Absolute path to its link target, or the error code readlink threw. */
	readonly readlink: Map<string, { target: string } | { code: string | undefined }>;
}

export function createPathWalkMemo(): PathWalkMemo {
	return judging ?? { realpath: new Map(), readlink: new Map() };
}

/** Return `realpathSync(entry)`, or null when the entry does not exist or cannot be resolved. */
export function realpathOrNull(entry: string): string | null {
	try {
		return realpathSync(entry);
	} catch {
		return null;
	}
}

/**
 * An existing folder spelled as it is on disk. Windows finds `c:\repo` and `C:\Repo` to be one folder and a process keeps
 * whichever it was started with: VS Code writes a small drive letter, PowerShell the name as typed. Sessions and trust go
 * by the text of the path. A link or a mapped drive keeps its own path and only gets the capital letter.
 */
export function folderAsOnDisk(folder: string): string {
	if (process.platform !== "win32") return folder;
	let spelled = folder;
	try {
		const real = realpathSync.native(folder);
		if (real.toLowerCase() === folder.toLowerCase()) spelled = real;
	} catch {
		// Some drives do not answer the native call; the path as given still works.
	}
	return spelled.charAt(0).toUpperCase() + spelled.slice(1);
}

/** The real path of an existing folder, spelled as on disk, so two names of one folder compare equal. Throws as realpathSync does. */
export function realFolder(folder: string): string {
	return folderAsOnDisk(realpathSync(folder));
}

/**
 * Resolve an absolute path to where a read or write through it would land.
 * Existing targets return their real path. Otherwise the walk starts at the
 * deepest ancestor realpath resolves and takes the rest one component at a
 * time: a symlink at any component, dangling or not, is read and resolution
 * continues against the link's directory, and the first missing component
 * ends the walk with the rest appended unresolved.
 *
 * The input is resolved lexically first, so `link/..` collapses before the
 * link is read. A path a tool call supplies goes through canonicalizeRawPath.
 *
 * Returns null when the path cannot be canonicalized: a link loop, more than
 * MAX_SYMLINK_HOPS links, or a component that cannot be inspected. A
 * containment check must treat null as outside every root.
 */
export function canonicalizePath(absPath: string, memo?: PathWalkMemo): string | null {
	const plain = process.platform === "win32" ? plainWindowsPath(absPath, process.cwd()) : absPath;
	return plain === null ? null : walkFrom(path.resolve(plain), [], memo);
}

/**
 * canonicalizePath for a raw path as a tool call or a shell command names it,
 * relative to base unless absolute, resolved the way the kernel resolves it.
 * path.resolve collapses `data/link/..` to `data` before the link is read; the
 * kernel reads the link and steps up from its target, so a redirect to
 * `data/link/../x` lands beside the target. Every component, `..` included,
 * goes through the canonicalizePath walk. Same null contract.
 */
export function canonicalizeRawPath(rawPath: string, base: string, memo?: PathWalkMemo): string | null {
	const absBase = path.isAbsolute(base) ? base : `${process.cwd()}${path.sep}${base}`;
	const joined =
		process.platform === "win32"
			? plainWindowsPath(rawPath, absBase)
			: path.isAbsolute(rawPath)
				? rawPath
				: `${absBase}${path.sep}${rawPath}`;
	if (joined === null) return null;
	// Memo keys are always resolved absolute paths (no `.` or `..` segments), so a string hit is exact.
	const hit = memo?.realpath.get(joined);
	if (typeof hit === "string") return hit;
	if (
		process.platform !== "win32" &&
		joined.startsWith("/") &&
		!joined.includes("//") &&
		!joined.includes("/.") &&
		!joined.endsWith("/")
	) {
		return walkFrom(joined, [], memo);
	}
	const { root } = path.parse(joined);
	const parts = joined
		.slice(root.length)
		.split(RAW_SEPARATORS)
		.filter((part) => part !== "" && part !== ".");
	const up = parts.indexOf("..");
	// Up to the first `..` the lexical and the physical reading agree.
	if (up === -1) return canonicalizePath(path.join(root, ...parts), memo);
	const physical = walkFrom(path.join(root, ...parts.slice(0, up)), parts.slice(up), memo);
	// Git Bash steps up from a link's target, every other Windows program from the folder the link is in.
	if (process.platform === "win32" && physical !== walkFrom(path.join(root, ...parts), [], memo)) return null;
	return physical;
}

/** Computers the workspace, its roots or a rule lies on. A judgement may look there; the user may still have to say yes. */
const ownHosts = new Set<string>();
/** The folders above the workspace, its roots and rules that are no links. No work in the workspace replaces them. */
const settled = new Map<string, null>();
/**
 * In the middle of a judgement: the answers so far, and each path looked at with the text of the link it is or null for
 * no link. Nothing changes the disk before the judgement ends, so every walk in it shares them.
 */
let judging:
	| (PathWalkMemo & { readonly links: Map<string, string | null>; addresses?: ReadonlyArray<{ address: string }> })
	| undefined;

/** The computer a path like `//server/share/x` names, or undefined for a path on a drive. */
function hostOf(target: string): string | undefined {
	return /^[\\/]{2}(?:[?.][\\/]UNC[\\/])?([^\\/?.][^\\/]*)[\\/]/iu.exec(target)?.[1]?.toLowerCase();
}

/** Take the computer that holds one of these folders as part of the work: `judgeByText` goes on looking there. */
export function knowHostsOf(folders: ReadonlyArray<string>): void {
	if (process.platform !== "win32") return;
	judgeByText(() => {
		for (const folder of folders) {
			for (let at: string | null | undefined = path.resolve(folder); at; at = wayOut(path.resolve(folder))) {
				const host = hostOf(at);
				if (host !== undefined) ownHosts.add(host);
			}
		}
		for (const [entry, link] of judging?.links ?? []) {
			if (link === null && !entry.startsWith(`${process.cwd()}\\`)) settled.set(entry, null);
		}
	});
}

/**
 * Run a judgement in which a path on another computer is taken by its text. Windows would contact that computer for any
 * question about the path, with the user's name, before the user was asked; one that never answers holds PanCode still
 * for 21 seconds.
 */
export function judgeByText<T>(judge: () => T): T {
	if (process.platform !== "win32") return judge();
	const outer = judging;
	judging ??= { ...createPathWalkMemo(), links: new Map(settled) };
	try {
		return judge();
	} finally {
		judging = outer;
	}
}

/**
 * In the middle of a judgement, where on another computer a path leads, by its own text or through a link on its way.
 * Undefined for a path that stays on this one. Windows follows every link at the first question about a path, so each
 * link is read before anything below it is asked about. Null when it cannot be said where a link leads.
 */
function wayOut(
	target: string,
	leaves = (at: string): boolean => isAnother(hostOf(at), ownHosts),
): string | null | undefined {
	if (judging === undefined) return undefined;
	let from = target;
	for (let hops = 0; hops <= WINDOWS_SYMLINK_HOPS; hops += 1) {
		if (leaves(from)) return from;
		const below: string[] = [];
		let entry = from;
		while (judging.links.get(entry) !== null && path.dirname(entry) !== entry) {
			below.push(path.basename(entry));
			entry = path.dirname(entry);
		}
		let link: string | null = null;
		while (link === null) {
			const part = below.pop();
			if (part === undefined) return undefined;
			entry = path.join(entry, part);
			link = judging.links.get(entry) ?? linkAt(entry);
			judging.links.set(entry, link);
		}
		// `\??\GLOBALROOT\Device\Mup\server\share` leads to a server too, and other devices to who knows where.
		const text = link.replace(/^\\\?\?\\/u, "\\\\?\\");
		if (/^\\\\\?\\(?!volume\{)/iu.test(text)) return null;
		from = path.resolve(path.dirname(entry), text, ...below.reverse());
	}
	return undefined;
}

/** The text of the link at a path, or null when there is none or it cannot be inspected; the walk says what is wrong then. */
export function linkAt(entry: string): string | null {
	try {
		const name = path.toNamespacedPath(entry);
		return lstatSync(name, { throwIfNoEntry: false })?.isSymbolicLink() ? readlinkSync(name) : null;
	} catch {
		return null;
	}
}

/** Whether a question to the disk about this path would leave this computer in the middle of a judgement. */
export function isOutOfSight(target: string): boolean {
	if (judging === undefined || judging.links.get(target) === null) return false;
	return wayOut(path.resolve(target)) !== undefined;
}

/** Whether a path leads to a computer that is no part of the work. */
export function isOnAnotherComputer(target: string): boolean {
	return judgeByText(() => isOutOfSight(target));
}

/** Whether a host is neither this machine nor among the known ones. */
function isAnother(host: string | undefined, known: ReadonlySet<string>): host is string {
	return host !== undefined && !known.has(host) && !isThisMachine(host);
}

/** Linux under WSL is this very machine, so a read there stays on it. With this empty it asks as any other computer does. */
const WSL_COMPUTERS = ["wsl.localhost", "wsl$"];

/**
 * The first computer on the way to a path a call names, this one and those in `free` left out: by the text, through a link
 * or behind a mapped drive. A rule's computer counts, though a judgement may look there. The way ends at a computer no
 * judgement looks at, a free one too. `at` is the place there, or null when a link leads who knows where.
 */
export function wayToAnother(
	rawPath: string,
	base: string,
	free: ReadonlySet<string>,
): { computer: string | undefined; at: string | null } | undefined {
	if (process.platform !== "win32") return undefined;
	let computer: string | undefined;
	const at = judgeByText(() =>
		wayOut(resolveOperand(base, rawPath), (place) => {
			const host = hostOf(place) ?? hostOf(canonicalizePath(path.parse(place).root, judging) ?? "");
			if (isAnother(host, free)) computer = host;
			return computer !== undefined || isAnother(host, ownHosts);
		}),
	);
	return computer === undefined && at !== null ? undefined : { computer, at: at ?? null };
}

/** The computers that may hear of a session in this folder unasked: those the folder lies on or is reached through, and WSL. */
export function freeComputers(folder: string): ReadonlySet<string> {
	const computers = new Set<string>();
	for (;;) {
		const next = wayToAnother(folder, folder, computers)?.computer;
		if (next === undefined) return new Set([...WSL_COMPUTERS, ...computers]);
		computers.add(next);
	}
}

/** The stream a file or a folder already is: `key.txt::$DATA` opens key.txt. */
const DEFAULT_STREAM = /:(?::\$DATA|(?:\$I30)?:\$INDEX_ALLOCATION)$/iu;

/** Whether a UNC path's host is this machine, so that its `C$` is drive C. */
function isThisMachine(host: string): boolean {
	const name = host.toLowerCase().replace(/@.*$|\.$/gu, "");
	const self = hostname().toLowerCase();
	if (name === "localhost" || name === self || name.startsWith(`${self}.`) || /^127\.[\d.]+$/u.test(name)) return true;
	// Windows opens `[::1]`, `0:0:0:0:0:0:0:1` and `--1.ipv6-literal.net` alike.
	const bare = name
		.replace(/(?:s\d+)?\.ipv6-literal\.net$/u, "")
		.replaceAll("-", ":")
		.replace(/^\[(.*)\]$/u, "$1")
		.replace(/%.*$/u, "");
	const address = isIPv6(bare) ? new SocketAddress({ address: bare, family: "ipv6" }).address : name;
	if (address === "::1") return true;
	// Windows takes milliseconds to list them.
	const own = judging?.addresses ?? Object.values(networkInterfaces()).flatMap((list) => list ?? []);
	if (judging !== undefined) judging.addresses = own;
	return own.some((entry) => entry.address === address);
}

/**
 * The absolute drive or share path a Windows path names, `..` and links left in. One file has many spellings there
 * (`\\?\C:\x`, `\\localhost\C$\x`, Git Bash's `/c/x`, `C:x`, `x::$DATA`), and each has to reach a comparison as the same
 * text. The tools open what this returns, so the file judged is the file touched.
 *
 * Null where the programs that may read the path do not agree on the file, or it does not say which file it is: a
 * device, a share of this machine that is not a drive, a drive as WSL shares it.
 */
function plainWindowsPath(raw: string, from: string): string | null {
	const base = path.resolve(from);
	const letterOf = (text: string): string | undefined => /^([a-z]):/iu.exec(text)?.[1]?.toUpperCase();
	let text = raw
		.replace(/^\/(?:\/{2,}|\.{1,2}\/+|[^/]+\/+\.\.\/+)+/u, "/")
		// Git Bash mounts the user's temporary folder there.
		.replace(/^\/tmp(?=\/|$)/u, () => tmpdir())
		.replace(/^\/(?:(?:proc\/)?cygdrive\/)?([a-z])(\/|$)/iu, (whole, letter: string, slash: string) =>
			// `/q` alone is more often a switch than a drive, unless it is the drive at hand.
			slash !== "" || letter.toUpperCase() === letterOf(base) ? `${letter}:\\` : whole,
		)
		.replaceAll("/", "\\");
	if (/^[a-z]:(?!\\)/iu.test(text)) {
		// `C:x` starts at the folder drive C is at.
		const folder = letterOf(text) === letterOf(base) ? base : path.resolve(text.slice(0, 2));
		text = `${folder}\\${text.slice(2)}`;
	} else if (letterOf(text) === undefined && !/^\\\\[^\\]+\\[^\\]/u.test(text)) {
		text = `${text.startsWith("\\") ? path.parse(base).root : `${base}\\`}${text}`;
	}
	const device = /^\\\\[?.]\\(.*)$/su.exec(text)?.[1];
	if (device !== undefined) {
		if (/^[a-z]:\\/iu.test(device)) text = device;
		else if (/^UNC\\/iu.test(device)) text = `\\\\${device.slice(4)}`;
		else return null;
	}
	const share = /^\\\\([^\\]+)\\([^\\]+)/u.exec(text);
	if (share?.[1] !== undefined && share[2] !== undefined) {
		if (isThisMachine(share[1])) {
			if (!/^[a-z]\$$/iu.test(share[2])) return null;
			text = `${share[2].charAt(0)}:\\${text.slice(share[0].length)}`;
		} else if (/^\\\\wsl(?:\$|\.localhost)\\[^\\]+\\+mnt\\+[a-z](?:\\|$)/iu.test(text)) return null;
	}
	const { root } = path.parse(text);
	const outOfSight = isOutOfSight(root);
	const parts = text
		.slice(root.length)
		.split("\\")
		.filter((part) => part !== "" && part !== ".");
	// `\\?\` tells Windows to take the names as they are.
	const verbatim = /^[\\/]{2}\?/u.test(raw);
	for (const [index, part] of parts.entries()) {
		const name = part.replace(DEFAULT_STREAM, "");
		parts[index] = name;
		if (name === "..") continue;
		// Windows programs drop one dot from the end of a folder's name and every dot and space from the end of the
		// path. Node and Git Bash open the name as written, so it is that name only where it exists and the other does not.
		const dropped = name.replace(index === parts.length - 1 ? /[. ]+$/u : /(?<!\.)\.$/u, "");
		if (dropped === name || dropped === "") continue;
		const folder = root + parts.slice(0, index).join("\\");
		if (outOfSight || isOutOfSight(folder)) parts[index] = verbatim ? name : dropped;
		else if (!existsSync(`${folder}\\${name}`)) {
			// No other program could open a new file of that name, and without the prefix it would be another file.
			if (verbatim) return null;
			parts[index] = dropped;
		} else if (!verbatim && existsSync(`${folder}\\${dropped}`)) return null;
	}
	return (letterOf(root) === undefined ? root : root.toUpperCase()) + parts.join("\\");
}

/** `path.resolve(base, operand)` for a word of a shell command. Git Bash spells drive C as `/c`, which Node takes for a folder. */
export function resolveOperand(base: string, operand: string): string {
	const plain = process.platform === "win32" ? plainWindowsPath(operand, base) : null;
	return path.resolve(base, plain ?? operand);
}

/** Node's own, which no unread link answers for (unread-links.ts). */
const ownRealpath = realpathSync;
const ownNativeRealpath = realpathSync.native;

/** realpath spelled as on disk: the long name for `SECRET~1`, the case the folder lists, the folder behind a mapped drive. */
function windowsRealpath(target: string): string {
	// A judgement asks which computer a drive is on. The answer of the unread links, "not there", would make it this one.
	const own = judging !== undefined && path.dirname(target) === target;
	try {
		// Without the prefix Windows would read `both.\x` as `both\x`.
		const real = (own ? ownNativeRealpath : realpathSync.native)(path.toNamespacedPath(target));
		// A link's text may name drive C as `\\localhost\C$`.
		return /^\\\\[^\\]+\\[a-z]\$(?:\\|$)/iu.test(real) ? (plainWindowsPath(real, real) ?? real) : real;
	} catch (error) {
		// Some drives do not answer the native call. One that says the file is missing has answered.
		if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
		return (own ? ownRealpath : realpathSync)(target);
	}
}

/**
 * One realpath(3) call where the platform has it. Node's JavaScript realpath
 * lstats every component of every path, which made a listing of a large
 * directory cost seconds. It keeps a Windows path as it was typed.
 */
const realpathImpl: (target: string) => string = process.platform === "win32" ? windowsRealpath : realpathSync.native;

function realpathOf(target: string, memo: PathWalkMemo | undefined): string | null {
	if (memo?.realpath.has(target)) return memo.realpath.get(target) as string | null;
	let resolved: string | null = null;
	try {
		resolved = path.resolve(realpathImpl(target));
	} catch {
		// Missing, or a link that does not resolve.
	}
	memo?.realpath.set(target, resolved);
	return resolved;
}

function readlinkOf(target: string, memo: PathWalkMemo | undefined): { target: string } | { code: string | undefined } {
	const known = memo?.readlink.get(target);
	if (known !== undefined) return known;
	let answer: { target: string } | { code: string | undefined };
	try {
		answer = { target: readlinkSync(target) };
	} catch (error) {
		answer = { code: (error as NodeJS.ErrnoException).code };
	}
	memo?.readlink.set(target, answer);
	return answer;
}

/** Resolve prefix, which holds no `..`, then walk the rest one component at a time. */
function walkFrom(prefix: string, rest: ReadonlyArray<string>, given: PathWalkMemo | undefined): string | null {
	const memo = given ?? judging;
	const away = wayOut(prefix);
	if (away !== undefined) return away && path.resolve(away, ...rest);
	// Fast path on POSIX when the parent directory is already canonical in `memo` and there are no trailing `..`
	// segments: one `readlink` proves plain file/dir (`EINVAL`) or missing entry (`ENOENT`) without a redundant
	// `realpath` syscall. Any symlink falls through to the full walk below.
	if (process.platform !== "win32" && memo !== undefined && rest.length === 0) {
		const slash = prefix.lastIndexOf("/");
		if (slash > 0) {
			const parentReal = memo.realpath.get(prefix.slice(0, slash));
			if (typeof parentReal === "string") {
				const base = prefix.slice(slash + 1);
				const next = parentReal === "/" ? `/${base}` : `${parentReal}/${base}`;
				const link = readlinkOf(next, memo);
				if ("code" in link) {
					if (link.code === "EINVAL") {
						memo.realpath.set(prefix, next);
						return next;
					}
					if (link.code === "ENOENT" || link.code === "ENOTDIR") return next;
					return null;
				}
			}
		}
	}
	const pending = [...rest];
	let cursor = prefix;
	let current = realpathOf(cursor, memo);
	while (current === null) {
		// Fall back toward the filesystem root for missing targets and for
		// paths whose links do not resolve.
		const parent = path.dirname(cursor);
		if (parent === cursor) return null;
		pending.unshift(path.basename(cursor));
		cursor = parent;
		current = realpathOf(cursor, memo);
	}

	// Only non-link components are appended, so current never holds a link
	// and `..` steps up from the real directory the way the kernel does.
	let hops = 0;
	while (pending.length > 0) {
		const part = pending.shift() as string;
		if (part === ".") continue;
		if (part === "..") {
			current = path.dirname(current);
			continue;
		}
		const next = path.join(current, part);
		// One readlink answers missing, plain, and link in a single call, which
		// keeps a plain missing path at one call more than realpath alone.
		const link = readlinkOf(next, memo);
		if ("code" in link) {
			const { code } = link;
			if (code === "EINVAL") {
				current = next;
				continue;
			}
			if (code === "ENOENT" || code === "ENOTDIR") {
				// Nothing below a missing entry is a link, so the rest appends as
				// is. A `..` in the rest climbs back to entries that can be links,
				// and a command that creates the missing directory first passes
				// through it as a plain one, so the walk goes on that way.
				if (!pending.includes("..")) return path.resolve(next, ...pending);
				current = next;
				continue;
			}
			return null;
		}
		const absolute = path.isAbsolute(link.target);
		const target = absolute && process.platform === "win32" ? plainWindowsPath(link.target, current) : link.target;
		if (target === null) return null;
		const out = wayOut(next);
		if (out !== undefined) return out && path.resolve(out, ...pending);
		hops += 1;
		if (hops > MAX_SYMLINK_HOPS) return null;
		const { root } = path.parse(target);
		if (absolute) current = root;
		pending.unshift(...target.slice(root.length).split(path.sep).filter(Boolean));
	}
	return current;
}

/**
 * canonicalizePath for callers that key or display a path rather than decide
 * containment. A path that cannot be canonicalized comes back lexically
 * resolved, so the syscall that follows reports the loop itself.
 */
export function canonicalizeExistingPath(absPath: string, memo?: PathWalkMemo): string {
	return canonicalizePath(absPath, memo) ?? path.resolve(absPath);
}
