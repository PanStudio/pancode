// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Links of a project that lead to another computer, on Windows. PanCode reads CLAUDE.md, `.pancode` and the like by itself,
 * from many places, and Windows sends the user's name to the computer a link leads to at the first question about it. So
 * such a link is found by its text before anything of the project is read, and from then on this process answers "not
 * there" for it, in the file functions of Node, until a call or a mention of the user's names it. A project without
 * such a link pays for a look at its folders and nothing else.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import fs, { type Dirent, lstatSync, readdirSync, readlinkSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { folderAsOnDisk, freeComputers, linkAt, realFolder, wayToAnother } from "./path-canonical.js";
import { projectLookupDirs } from "./project-root.js";

/** Folders of coding agents. PanCode reads what lies in them by itself, down to a skill of a plugin. */
const AGENT_FOLDERS = ".pancode .claude .agents .github .codex .gemini .opencode .cursor .windsurf .cline .clinerules";
const LEVELS_READ = 5;
/** Folders in them that hold checkouts and results. */
const NOT_READ = new Set(["worktrees", "runs", "artifacts", "node_modules", ".git"]);

/** What PanCode reads by itself at the top of a project, in the order the notice names them; the last row is a bare repository. */
const NAMES_READ =
	`claude.md claude.local.md agents.md pancode.md pancode.override.md pancode-dev.md codex.md gemini.md context.md
conventions.md .cursorrules .windsurfrules ${AGENT_FOLDERS}
package.json cargo.toml go.mod pyproject.toml tsconfig.json makefile justfile cmakelists.txt cmakepresets.json setup.py setup.cfg
requirements.txt pytest.ini tox.ini noxfile.py conftest.py pom.xml build.gradle build.gradle.kts gemfile composer.json mix.exs
package.swift flake.nix dockerfile taskfile.yml compile_commands.json biome.json biome.jsonc .prettierrc .prettierrc.json
pnpm-workspace.yaml pnpm-lock.yaml package-lock.json yarn.lock bun.lock uv.lock .venv node_modules tests test .circleci
.gitlab-ci.yml .travis.yml azure-pipelines.yml jenkinsfile .mcp.json opencode.json opencode.jsonc readme.md readme.rst readme.txt readme
contributing.md changelog.md security.md description citation.cff codemeta.json
head config commondir objects refs`.split(/\s+/u);
const RANK = new Map(NAMES_READ.map((name, rank) => [name, rank]));
const LEVELS = new Map([
	...AGENT_FOLDERS.split(" ").map((name) => [name, LEVELS_READ] as const),
	...[".circleci", "tests", "test"].map((name) => [name, 1] as const),
]);

interface UnreadLink {
	path: string;
	/** Null once a judgement found that it leads nowhere else; the next question judges it again. */
	text: string | null;
	computer: string;
	/** The folders a project was entered at with this link on its way, by the name used or by the real path. */
	entered: Set<string>;
	key: string;
	/** Where it leads, or null when nobody can say. */
	awayKey: string | null;
	/** The computers that may hear of the project it was found in. */
	free: () => ReadonlySet<string>;
}

const unread: UnreadLink[] = [];
/** Node's own, which no unread link answers for. */
const textAt = readlinkSync;
/** Whether the place a link leads to is closed as well, for code that reads the link's text and walks along it. */
let placesClosed = true;
/** The links the call at hand was allowed to follow. */
const followed = new AsyncLocalStorage<ReadonlySet<UnreadLink>>();

/** One text for each way Node takes a path. */
function keyOf(target: string): string {
	return path
		.resolve(target)
		.replace(/^\\\\[?.]\\(UNC\\)?/iu, (_, unc) => (unc ? "\\\\" : ""))
		.replace(/\\+$/u, "")
		.toLowerCase();
}

/** Take the link for unread when its text leads to another computer; `entered` is null when a call lists or asks about it. */
function leaveUnread(at: string, entered: string | null, free: () => ReadonlySet<string>): boolean {
	const key = keyOf(at);
	const known = unread.find((link) => link.key === key);
	// The judgement passes every link here: a question of it that the list answered could start the same judgement again.
	const way = followed.run(new Set(unread), () => wayToAnother(at, path.dirname(at), free()));
	if (way === undefined || (way.computer === undefined && way.at !== null)) {
		if (known !== undefined) known.text = null;
		return false;
	}
	const text = textAt(at);
	const computer = way.computer ?? /\\Mup\\([^\\]+)/iu.exec(text)?.[1] ?? "unknown";
	const awayKey = way.at === null || !placesClosed ? null : keyOf(way.at);
	if (unread.length === 0) replaceFileCalls();
	const link = Object.assign(known ?? { path: at, key, entered: new Set<string>() }, { text, computer, awayKey, free });
	if (entered !== null) link.entered.add(entered);
	// Met again at its place in the folder's own order, which is the one the notice names them in.
	if (known !== undefined && entered !== null) unread.splice(unread.indexOf(known), 1);
	if (known === undefined || entered !== null) unread.push(link);
	return true;
}

/**
 * Whether a listed link leads to another computer now. A real file or another link can be in its place, and only the link
 * is looked at, which lies in the project. One that is gone stays listed: the next `git switch` may bring it back.
 */
function leadsAway(link: UnreadLink): boolean {
	// Unless a folder above it is such a link by now: a look below that one would reach the computer.
	if (unread.filter(({ key }) => link.key.startsWith(`${key}\\`)).some(leadsAway)) return true;
	let text: string;
	try {
		text = textAt(link.path);
	} catch {
		// Gone, or no link any more.
		return false;
	}
	return text === link.text || leaveUnread(link.path, null, link.free);
}

function entriesOf(folder: string): Dirent[] {
	try {
		return readdirSync(folder, { withFileTypes: true });
	} catch {
		// Not a folder, or one nobody may list: nothing in it is read either.
		return [];
	}
}

/**
 * Leave a link unread that a call only lists, whatever its name: the call was allowed for the folder, not for the
 * computer the link leads to.
 */
export function leaveListedLinkUnread(at: string): void {
	if (process.platform !== "win32" || linkAt(at) === null) return;
	leaveUnread(at, null, () => freeComputers(path.dirname(at)));
}

/** Find the links to other computers PanCode would follow by itself in a session entered at this folder. */
export function leaveLinksUnread(entered: string): void {
	if (process.platform !== "win32") return;
	let known: ReadonlySet<string> | undefined;
	const free = (): ReadonlySet<string> => {
		known ??= freeComputers(entered);
		return known;
	};
	const visit = (entry: Dirent, start: string, levels: number, hops: number): void => {
		const at = path.join(entry.parentPath, entry.name);
		const link = entry.isSymbolicLink();
		if ((link && (hops === 0 || leaveUnread(at, start, free))) || levels === 0 || entry.isFile()) return;
		if (NOT_READ.has(entry.name.toLowerCase())) return;
		for (const below of entriesOf(at)) visit(below, start, levels - 1, link ? hops - 1 : hops);
	};
	for (const start of new Set([entered, realFolder(entered)])) {
		// The lookup of the project's folders follows these two in each folder above, so they come first.
		for (let folder = start; ; folder = path.dirname(folder)) {
			for (const name of [".pancode", "PANCODE.md"]) {
				const at = path.join(folder, name);
				if (lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink()) leaveUnread(at, start, free);
			}
			if (path.dirname(folder) === folder) break;
		}
		for (const folder of projectLookupDirs(start)) {
			const rank = (entry: Dirent): number => RANK.get(entry.name.toLowerCase()) ?? -1;
			const read = entriesOf(folder).filter((entry) => rank(entry) >= 0);
			for (const entry of read.sort((a, b) => rank(a) - rank(b))) {
				visit(entry, start, LEVELS.get(entry.name.toLowerCase()) ?? 0, 2);
			}
		}
	}
}

/** For a process that serves several projects at once: where a link of one leads may be the folder of another. */
export function leavePlacesOpen(): void {
	placesClosed = false;
}

/** Leave such links unread in the folder this process is in, and in each one it changes to, before it reads anything there. */
export function guardWorkingFolder(): void {
	if (process.platform !== "win32") return;
	const enter = process.chdir.bind(process);
	process.chdir = (folder) => {
		enter(folder);
		leaveLinksUnread(process.cwd());
	};
	process.chdir(folderAsOnDisk(process.cwd()));
}

/** The one line that names what a session entered at this folder left unread, or null. */
export function unreadLinksNotice(entered: string): string | null {
	const links = unread.filter((link) => link.entered.has(entered) && leadsAway(link));
	if (links.length === 0) return null;
	const few = (names: string[]): string =>
		names.length > 3 ? `${names.slice(0, 3).join(", ")} and ${names.length - 3} more` : names.join(", ");
	const computers = [...new Set(links.map(({ computer }) => computer))];
	const kind =
		links.length === 1
			? "a link to another computer"
			: `links to ${computers.length === 1 ? "another computer" : "other computers"}`;
	const paths = links.map((link) => path.relative(entered, link.path).replaceAll("\\", "/"));
	return `Left unread, ${kind} (${few(computers)}): ${few(paths)}`;
}

/** The unread links a question about this path would follow: `itself` for a call that follows the path's own link. */
function linksOn(target: unknown, itself: boolean): UnreadLink[] {
	let at: string;
	try {
		if (target instanceof URL) at = keyOf(fileURLToPath(target));
		else if (typeof target === "string" || Buffer.isBuffer(target)) at = keyOf(String(target));
		else return [];
	} catch {
		// Not a path; the call itself says so.
		return [];
	}
	return unread.filter(
		({ key, awayKey }) =>
			(itself && at === key) ||
			at.startsWith(`${key}\\`) ||
			// Who reads the link's text and walks along it asks about each folder on the way.
			(awayKey !== null && (`${at}\\`.startsWith(`${awayKey}\\`) || awayKey.startsWith(`${at}\\`))),
	);
}

function unreadLinkOn(target: unknown, itself: boolean): UnreadLink | undefined {
	if (unread.length === 0) return undefined;
	const links = linksOn(target, itself);
	const allowed = followed.getStore();
	return links.some((link) => allowed?.has(link)) ? undefined : links.find(leadsAway);
}

/** Do the work of a call or a mention that names these places: with the user's yes it goes through the links on the way. */
export function followNamedLinks<T>(named: () => ReadonlyArray<string>, work: () => T): T {
	if (unread.length === 0) return work();
	const links = named().flatMap((place) => linksOn(place, true));
	return links.length === 0 ? work() : followed.run(new Set([...(followed.getStore() ?? []), ...links]), work);
}

/** Why nothing can be written at this path, or null when no unread link is on the way. */
export function unreadLinkError(target: unknown): Error | null {
	const link = unreadLinkOn(target, true);
	if (link === undefined) return null;
	const message = `${link.path} is a link to ${link.text} on another computer, so it was left unread; remove the link to write there`;
	return Object.assign(new Error(message), { code: "EHOSTUNREACH" });
}

/** What a file call does with a path: read or write through a link there, or take the link itself. */
type Use = "read" | "write" | "itself" | "text";
const FILE_CALLS: Readonly<Record<string, readonly Use[]>> = {
	...Object.fromEntries(
		"access exists open opendir readFile readdir realpath stat statfs watch".split(" ").map((name) => [name, ["read"]]),
	),
	...Object.fromEntries(
		"appendFile chmod chown mkdir mkdtemp truncate utimes writeFile".split(" ").map((name) => [name, ["write"]]),
	),
	...Object.fromEntries("lchown lstat lutimes readlink rm rmdir unlink".split(" ").map((name) => [name, ["itself"]])),
	copyFile: ["read", "write"],
	cp: ["read", "write"],
	link: ["itself", "write"],
	rename: ["itself", "write"],
	symlink: ["text", "write"],
};

const WRITE_FLAGS = fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT;

/** What the call throws because of an unread link, or undefined when none is on the way. */
function refusal(name: string, uses: readonly Use[], args: readonly unknown[]): Error | undefined {
	for (const [index, use] of uses.entries()) {
		if (use === "text" || unreadLinkOn(args[index], use !== "itself") === undefined) continue;
		const flags = name === "open" ? args[1] : undefined;
		const opensToWrite =
			typeof flags === "number" ? (flags & WRITE_FLAGS) !== 0 : typeof flags === "string" && /[wa+]/u.test(flags);
		if (use === "write" || (name === "open" && opensToWrite)) return unreadLinkError(args[index]) ?? undefined;
		const message = `ENOENT: no such file or directory, ${name} '${String(args[index])}'`;
		return Object.assign(new Error(message), { code: "ENOENT", errno: -4058, syscall: name, path: String(args[index]) });
	}
	return undefined;
}

/** Whether the caller takes "not there" for an answer and wants no error; `lstat` offers that in its sync form alone. */
function mayBeMissing(name: string, options: unknown): boolean {
	const wanted = options as { throwIfNoEntry?: boolean; force?: boolean } | null | undefined;
	return name === "stat" || name === "lstatSync"
		? wanted?.throwIfNoEntry === false
		: name === "rm" && wanted?.force === true;
}

type FileCall = (...args: unknown[]) => unknown;

/** Put the answer for unread links before the file functions of Node, for every module that imports them. */
function replaceFileCalls(): void {
	const replace = (owner: object, name: string, refuse: (args: unknown[]) => [answer: unknown] | null): void => {
		const table = owner as Record<string, FileCall | undefined>;
		const call = table[name];
		if (call === undefined) return;
		const guarded: FileCall = (...args) => {
			const refused = refuse(args);
			return refused === null ? call(...args) : refused[0];
		};
		table[name] = Object.defineProperties(guarded, Object.getOwnPropertyDescriptors(call));
	};
	for (const [name, uses] of Object.entries(FILE_CALLS)) {
		const sync = (args: unknown[]): [unknown] | null => {
			const error = refusal(name, uses, args);
			if (error === undefined) return null;
			if (name === "exists") return [false];
			if (mayBeMissing(name === "lstat" ? "lstatSync" : name, args[1])) return [undefined];
			throw error;
		};
		const callback = (args: unknown[]): [unknown] | null => {
			const done = args.at(-1);
			if (typeof done !== "function" || name === "watch") return sync(args);
			const error = refusal(name, uses, args);
			if (error === undefined) return null;
			process.nextTick(done as FileCall, name === "exists" ? false : mayBeMissing(name, args[1]) ? null : error);
			return [undefined];
		};
		const promise = (args: unknown[]): [unknown] | null => {
			const error = refusal(name, uses, args);
			if (error === undefined) return null;
			return [mayBeMissing(name, args[1]) ? Promise.resolve() : Promise.reject(error)];
		};
		if (name === "realpath") {
			replace(fs.realpath, "native", callback);
			replace(fs.realpathSync, "native", sync);
		}
		replace(fs, `${name}Sync`, sync);
		replace(fs, name, callback);
		if (name !== "watch") replace(fs.promises, name, promise);
	}
	syncBuiltinESMExports();
}
