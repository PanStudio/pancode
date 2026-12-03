// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { createHash } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	type Stats,
} from "node:fs";
import path from "node:path";
import { isSameOrDescendant } from "../../core/path-containment.js";

export interface ExtensionContentDigestOptions {
	/** Root-relative regular files whose exact hashed bytes should be returned. */
	capture?: ReadonlyArray<string>;
	/** Reject absolute symlink targets (required before `cpSync(..., { verbatimSymlinks: true })`, item 228). */
	portableLinks?: boolean;
}

export interface ExtensionContentDigestResult {
	digest: string;
	captured: ReadonlyMap<string, Buffer>;
}

function digestFrame(hash: ReturnType<typeof createHash>, kind: string, relativePath: string, payload?: Buffer): void {
	const header = Buffer.from(
		`${kind}\0${relativePath.replaceAll(path.sep, "/")}\0${payload?.byteLength ?? 0}\0`,
		"utf8",
	);
	hash.update(header);
	if (payload) hash.update(payload);
	hash.update("\0");
}

function sameFileState(left: Stats, right: Stats): boolean {
	return (
		left.dev === right.dev &&
		left.ino === right.ino &&
		left.mode === right.mode &&
		left.nlink === right.nlink &&
		left.size === right.size &&
		left.mtimeMs === right.mtimeMs &&
		left.ctimeMs === right.ctimeMs
	);
}

function readStableRegularFile(filePath: string, inspected: Stats): Buffer {
	const fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
	try {
		const opened = fstatSync(fd);
		if (!opened.isFile() || opened.nlink !== 1 || !sameFileState(inspected, opened)) {
			throw new Error(`extension file changed while being opened: ${filePath}`);
		}
		const payload = readFileSync(fd);
		if (!sameFileState(opened, fstatSync(fd))) {
			throw new Error(`extension file changed while being hashed: ${filePath}`);
		}
		return payload;
	} finally {
		closeSync(fd);
	}
}

const MAX_LINK_HOPS = 40;
const LINK_SEP = process.platform === "win32" ? /[\\/]/u : /\//u;

function resolveAbsoluteLinkIntoRoot(
	linkPath: string,
	target: string,
	canonicalRoot: string,
	portableLinks: boolean,
): string[] {
	if (portableLinks) {
		throw new Error(
			`symbolic link uses an absolute target (not portable; escapes the extension root after install): ${linkPath}`,
		);
	}
	const rel = path.relative(canonicalRoot, path.resolve(target));
	if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
		throw new Error(`symbolic link escapes the extension root: ${linkPath}`);
	}
	return rel.split(LINK_SEP);
}

/**
 * Walk a symlink step by step from `linkDirCanonical`, checking every intermediate directory and symlink hop against
 * `canonicalRoot` (item 228). Matches kernel path resolution without mixing `realpathSync` implementations: splits on
 * `/` only on POSIX (both on win32), requires every middle step to be a directory, bounds symlink hops at 40, and
 * rejects absolute targets under `portableLinks: true`. Returns the canonical endpoint inside `canonicalRoot`.
 */
function walkContainedLink(
	linkPath: string,
	linkDirCanonical: string,
	target: string,
	canonicalRoot: string,
	portableLinks: boolean,
): string {
	let current = path.isAbsolute(target) ? canonicalRoot : linkDirCanonical;
	const stack = (
		path.isAbsolute(target)
			? resolveAbsoluteLinkIntoRoot(linkPath, target, canonicalRoot, portableLinks)
			: target.split(LINK_SEP)
	).reverse();
	let hops = 0;
	while (stack.length > 0) {
		const segment = stack.pop();
		if (segment === undefined || segment === "" || segment === ".") continue;
		if (segment === "..") {
			current = path.dirname(current);
			if (!isSameOrDescendant(current, canonicalRoot)) {
				throw new Error(`symbolic link escapes the extension root: ${linkPath}`);
			}
			continue;
		}
		const next = path.join(current, segment);
		if (!isSameOrDescendant(next, canonicalRoot)) {
			throw new Error(`symbolic link escapes the extension root: ${linkPath}`);
		}
		let info: Stats;
		try {
			info = lstatSync(next);
		} catch {
			throw new Error(`symbolic link is dangling or escapes the extension root: ${linkPath}`);
		}
		if (info.isSymbolicLink()) {
			hops += 1;
			if (hops > MAX_LINK_HOPS) {
				throw new Error(`symbolic link escapes the extension root: ${linkPath}`);
			}
			const hopTarget = readlinkSync(next);
			let hopParts: string[];
			if (path.isAbsolute(hopTarget)) {
				current = canonicalRoot;
				hopParts = resolveAbsoluteLinkIntoRoot(linkPath, hopTarget, canonicalRoot, portableLinks);
			} else {
				hopParts = hopTarget.split(LINK_SEP);
			}
			for (let i = hopParts.length - 1; i >= 0; i -= 1) stack.push(hopParts[i] as string);
			continue;
		}
		if (stack.length > 0 && !info.isDirectory()) {
			throw new Error(`symbolic link is dangling or escapes the extension root: ${linkPath}`);
		}
		current = next;
	}
	return current;
}

function readStableContainedLink(
	linkPath: string,
	linkDirCanonical: string,
	inspected: Stats,
	canonicalRoot: string,
	portableLinks = false,
): Buffer {
	const target = readlinkSync(linkPath);
	const endpoint = walkContainedLink(linkPath, linkDirCanonical, target, canonicalRoot, portableLinks);
	const after = lstatSync(linkPath);
	if (!after.isSymbolicLink() || !sameFileState(inspected, after)) {
		throw new Error(`symbolic link changed while being hashed: ${linkPath}`);
	}
	const targetAfter = readlinkSync(linkPath);
	if (
		targetAfter !== target ||
		walkContainedLink(linkPath, linkDirCanonical, targetAfter, canonicalRoot, portableLinks) !== endpoint
	) {
		throw new Error(`symbolic link changed or escapes the extension root: ${linkPath}`);
	}
	return Buffer.from(target, "utf8");
}

function assertStableDirectory(
	directoryPath: string,
	inspected: Stats,
	canonicalDirectory: string,
	canonicalRoot: string,
	expectedEntries?: readonly string[],
): void {
	const after = lstatSync(directoryPath);
	if (!after.isDirectory() || !sameFileState(inspected, after)) {
		throw new Error(`extension directory changed while being hashed: ${directoryPath}`);
	}
	const canonicalAfter = realpathSync(directoryPath);
	if (canonicalAfter !== canonicalDirectory || !isSameOrDescendant(canonicalAfter, canonicalRoot)) {
		throw new Error(`extension directory changed or escapes the extension root: ${directoryPath}`);
	}
	if (expectedEntries !== undefined) {
		const currentEntries = readdirSync(directoryPath).sort();
		if (
			currentEntries.length !== expectedEntries.length ||
			currentEntries.some((entry, index) => entry !== expectedEntries[index])
		) {
			throw new Error(`extension directory entries changed while being hashed: ${directoryPath}`);
		}
	}
}

function readStableDirectory(
	directoryPath: string,
	inspected: Stats,
	canonicalRoot: string,
): { canonicalDirectory: string; entries: string[] } {
	const canonicalDirectory = realpathSync(directoryPath);
	if (!isSameOrDescendant(canonicalDirectory, canonicalRoot)) {
		throw new Error(`extension directory escapes the extension root: ${directoryPath}`);
	}
	const entries = readdirSync(directoryPath).sort();
	// A case-folding or normalizing file system stores two such names as one file, so the
	// tree would mean different bytes on another machine than the digest recorded here.
	const folded = new Map<string, string>();
	for (const entry of entries) {
		const key = entry.normalize("NFC").toLowerCase();
		const earlier = folded.get(key);
		if (earlier !== undefined) {
			throw new Error(
				`extension directory names collide on a portable file system: ${earlier} and ${entry} in ${directoryPath}`,
			);
		}
		folded.set(key, entry);
	}
	assertStableDirectory(directoryPath, inspected, canonicalDirectory, canonicalRoot);
	return { canonicalDirectory, entries };
}

/**
 * Hash an extension tree in stable relative-path order. File names, node kinds,
 * symlink targets, empty directories, and file bytes are all integrity-bound.
 * Symlinks must resolve within the package so their content cannot drift outside
 * the tree without changing the digest.
 */
export function extensionContentDigestWithCapture(
	root: string,
	options: ExtensionContentDigestOptions = {},
): ExtensionContentDigestResult {
	const resolvedRoot = path.resolve(root);
	const rootStat = lstatSync(resolvedRoot);
	if (rootStat.isSymbolicLink()) {
		throw new Error(`extension root must be a directory, not a symbolic link: ${resolvedRoot}`);
	}
	if (!rootStat.isDirectory()) {
		throw new Error(`extension root must be a directory: ${resolvedRoot}`);
	}
	const canonicalRoot = realpathSync(resolvedRoot);
	const canonicalizedRootStat = lstatSync(resolvedRoot);
	if (!canonicalizedRootStat.isDirectory() || !sameFileState(rootStat, canonicalizedRootStat)) {
		throw new Error(`extension root changed while being canonicalized: ${resolvedRoot}`);
	}
	const hash = createHash("sha256");
	const requested = new Set((options.capture ?? []).map((entry) => entry.replaceAll(path.sep, "/")));
	const captured = new Map<string, Buffer>();
	const visit = (absolutePath: string, relativePath: string, parentCanonicalDir: string): void => {
		const stat = lstatSync(absolutePath);
		if (stat.isSymbolicLink()) {
			if (relativePath === "") {
				throw new Error(`extension root changed to a symbolic link while being hashed: ${absolutePath}`);
			}
			digestFrame(
				hash,
				"link",
				relativePath,
				readStableContainedLink(absolutePath, parentCanonicalDir, stat, canonicalRoot, options.portableLinks === true),
			);
			return;
		}
		if (stat.isDirectory()) {
			digestFrame(hash, "directory", relativePath);
			const { canonicalDirectory, entries } = readStableDirectory(absolutePath, stat, canonicalRoot);
			for (const entry of entries) {
				visit(path.join(absolutePath, entry), relativePath ? path.join(relativePath, entry) : entry, canonicalDirectory);
			}
			assertStableDirectory(absolutePath, stat, canonicalDirectory, canonicalRoot, entries);
			return;
		}
		if (stat.isFile()) {
			if (stat.nlink !== 1) {
				throw new Error(`hard-linked file is unsupported in an extension: ${absolutePath}`);
			}
			const payload = readStableRegularFile(absolutePath, stat);
			digestFrame(hash, "file", relativePath, payload);
			const key = relativePath.replaceAll(path.sep, "/");
			if (requested.has(key)) captured.set(key, payload);
			return;
		}
		throw new Error(`unsupported filesystem entry in extension: ${absolutePath}`);
	};
	visit(resolvedRoot, "", canonicalRoot);
	return { digest: hash.digest("hex"), captured };
}

export function extensionContentDigest(root: string, options?: ExtensionContentDigestOptions): string {
	return extensionContentDigestWithCapture(root, options).digest;
}
