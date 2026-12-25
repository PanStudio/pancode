// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { deserialize, serialize } from "node:v8";
import { runningBuildId } from "./build-id.js";
import { kernelFilesystem } from "./filesystem-kind.js";
import { ownerIdentity } from "./process-identity.js";
import { safeResourceWrite } from "./safe-resource-write.js";
import { pancodeCacheDir, pancodeCachePath } from "./xdg.js";

/**
 * A verified plugin or extension tree stays verified while nothing in it has changed.
 *
 * Every listing re-verifies each installed tree against its recorded digest: it reads and hashes every file and
 * canonicalizes every directory, about 5 ms a plugin. Listings happen on every discovery, every reload and every
 * turn start, so a home with 39 plugins spent 200 ms of blocked main thread on each, and several of them in a
 * session's first seconds. Whether a tree changed can be answered from `lstat` alone, as git's index does: an
 * unprivileged process cannot rewrite a file, replace it, or add or remove an entry without moving that entry's or
 * its directory's inode, size, mtime or ctime. So a listing first takes the tree's stamp (one `lstat` per entry,
 * 7 ms for all 39 trees) and reads the tree again only when the stamp differs from the one its last verification
 * was taken under. Revocation and drift still take effect on the next read.
 *
 * The stamp names every entry by path with its device, inode, mode, link count, size, mtime and ctime, and a link
 * by its target. ctime cannot be set from userland, so a rewrite that puts the old mtime back is still caught, and
 * an added, removed or renamed entry moves its directory.
 *
 * A terminal session leaves its verdicts for the next start (`keepVerifiedPackages`), which took 55 ms of 850 to hash
 * the same trees again. Between processes an equal stamp has to prove what the digest proves, so a verdict is left only
 * for a tree that lies whole on the device of PanCode's cache root, a disk file system of the Linux kernel: elsewhere
 * (FUSE, a network share, Windows, a mount inside the tree) ctime may be anyone's to set, and a disk that can be
 * swapped for another takes the kept file with it. It holds for one build, whose manifest reader it carries, and one
 * boot of the machine: only a disk edited while the system was down could show an old ctime on new bytes. The file
 * lies where no sandboxed command or file tool may write, beside the bytecode PanCode runs from there. Installs,
 * enablement, revocations and trust are never kept: every listing reads those from their own records.
 */

interface Verified {
	stamp: string;
	/** Whether the verdict may outlive this process. */
	lasting: boolean;
	candidate: unknown;
}

/**
 * An entry changed this recently can change again inside one tick of a coarse timestamp, so a tree is verified from
 * its bytes on every listing until it has been still this long. FAT keeps mtime to two seconds.
 */
const SETTLED_NS = 3_000_000_000n;
/**
 * A page written through a shared mapping can be written again without moving ctime until the kernel has written it
 * back, 35 s later at most by default. Bytes read after this long still are the ones ctime speaks for.
 */
const WRITTEN_BACK_NS = 60_000_000_000n;
/** Installs are few; a process that walks many scratch homes just verifies again. */
const MAX_KEPT = 512;

const KEPT_FILE = "verified-packages.v8";

let verified: Map<string, Verified> | null = null;
let unsaved = false;
/** What a kept verdict depends on besides its tree; null where none may be kept, a source run included. */
let keptUnder: { key: string; device: bigint } | null = null;

function verifiedTrees(): Map<string, Verified> {
	if (verified) return verified;
	verified = new Map();
	const { bootId } = ownerIdentity();
	const cache = pancodeCachePath();
	if (runningBuildId === null || bootId === null || kernelFilesystem(cache) !== "disk") return verified;
	try {
		const device = statSync(cache, { bigint: true }).dev;
		keptUnder = { key: `${runningBuildId} ${bootId} ${device}`, device };
		const kept = deserialize(readFileSync(path.join(cache, KEPT_FILE)));
		if (kept.key === keptUnder.key && kept.trees instanceof Map) verified = kept.trees as Map<string, Verified>;
	} catch {
		// Nothing kept, or nothing readable: every tree is verified from its bytes.
	}
	return verified;
}

/** Leave this process's verdicts for the next start, if it reached one the file lacks. */
export function keepVerifiedPackages(): void {
	if (!unsaved || !verified || !keptUnder) return;
	unsaved = false;
	const trees = new Map([...verified].filter(([, tree]) => tree.lasting));
	safeResourceWrite(path.join(pancodeCacheDir(), KEPT_FILE), serialize({ key: keptUnder.key, trees }), {
		durable: false,
		mode: 0o600,
	});
}

/**
 * Trees seen with an entry still settling, and when that entry will have been still long enough. Until then a
 * listing hashes without walking for a stamp nobody could use: a tree installed a moment ago costs one `lstat` more
 * than it did, once.
 */
const settling = new Map<string, bigint>();

function bounded<K, V>(map: Map<K, V>): void {
	const oldest = map.keys().next();
	if (map.size > MAX_KEPT && !oldest.done) map.delete(oldest.value);
}

class Unsettled extends Error {
	constructor(readonly until: bigint) {
		super("unsettled");
	}
}

/**
 * The identity of every entry under `root`; or the time its first unsettled entry will have settled; or null when
 * the tree cannot be read, which the verification that follows reports.
 */
function treeStamp(root: string, now: bigint): Pick<Verified, "stamp" | "lasting"> | bigint | null {
	try {
		const hash = createHash("sha256");
		let lasting = true;
		const visit = (absolute: string, relative: string): void => {
			const stat = lstatSync(absolute, { bigint: true });
			const changed = stat.mtimeNs > stat.ctimeNs ? stat.mtimeNs : stat.ctimeNs;
			if (now - changed < SETTLED_NS) throw new Unsettled(changed + SETTLED_NS);
			lasting &&= stat.dev === keptUnder?.device && now - changed >= WRITTEN_BACK_NS;
			hash.update(
				`\0${relative}\0${stat.mode}:${stat.dev}:${stat.ino}:${stat.nlink}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`,
			);
			// A link's own identity already moves when it is replaced; its target is named so the reason is in the stamp.
			if (stat.isSymbolicLink()) hash.update(`\0->${readlinkSync(absolute)}`);
			if (!stat.isDirectory()) return;
			for (const entry of readdirSync(absolute).sort()) visit(path.join(absolute, entry), `${relative}/${entry}`);
		};
		visit(root, "");
		// A swapped ancestor symlink leaves every entry's own identity alone on a copied tree.
		hash.update(`\0@${realpathSync.native(root)}`);
		return { stamp: hash.digest("hex"), lasting };
	} catch (error) {
		return error instanceof Unsettled ? error.until : null;
	}
}

/**
 * `read(root)`, skipped when the tree is entry-for-entry the one a previous read verified. Only a valid candidate
 * is kept: a failure may not last, and its diagnostics should come from the disk each time. `read` is a function of
 * the tree alone, and `kind` tells the two package readers' answers for one root apart.
 */
export function verifiedCandidate<T extends { valid: boolean }>(
	kind: "plugin" | "extension",
	root: string,
	read: (root: string) => T,
): T {
	const tree = path.resolve(root);
	const key = `${kind}:${tree}`;
	const verified = verifiedTrees();
	const now = BigInt(Date.now()) * 1_000_000n;
	const until = settling.get(key);
	if (until !== undefined && now < until) {
		verified.delete(key);
		return read(root);
	}
	settling.delete(key);
	const before = treeStamp(tree, now);
	const stamped = typeof before === "object" ? before : null;
	const kept = verified.get(key);
	if (stamped && kept?.stamp === stamped.stamp) return structuredClone(kept.candidate) as T;
	verified.delete(key);
	if (typeof before === "bigint") {
		settling.set(key, before);
		bounded(settling);
	}
	const candidate = read(root);
	// Taken on both sides of the read: a tree that moved while it was hashed is not kept under either stamp.
	const after = candidate.valid && stamped ? treeStamp(tree, now) : null;
	if (stamped && typeof after === "object" && after?.stamp === stamped.stamp) {
		verified.set(key, { ...stamped, candidate: structuredClone(candidate) });
		unsaved ||= stamped.lasting;
		bounded(verified);
	}
	return candidate;
}
