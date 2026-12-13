// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { canonicalizeExistingPath } from "./path-canonical.js";
import { type OwnerIdentity, ownerIdentity, ownerState } from "./process-identity.js";
import { safeResourceWrite } from "./safe-resource-write.js";
import { withStateFileLockSync } from "./state-file-lock.js";
import { isRecord } from "./type-guards.js";
import { pancodeStateDir } from "./xdg.js";

/**
 * Dev extension folders are authored by one session at a time. A session
 * registers each folder it loads here; another live session neither loads it
 * nor lets its model write it. Nothing is shared: a folder two sessions both
 * want belongs to whichever registered first until that process exits.
 */
interface DevRootRecord extends OwnerIdentity {
	owner: string;
	registeredAt: string;
}

interface DevRootFile {
	version: 1;
	roots: Record<string, DevRootRecord>;
}

/** Identifies this process's session for the life of the process, so a restart is a new owner. */
const OWNER = randomUUID();

/** The session this process acts for: itself, until a dispatched worker adopts the session that spawned it. */
let actingFor: string = OWNER;

/**
 * The token a session hands its own workers on the worker spec, so they count
 * as the owner of its dev roots. It travels only on that spec: never in an
 * environment, a prompt, a log or a file other than the registry.
 */
export function devRootOwnerForWorkers(): string {
	return OWNER;
}

/**
 * A worker acts for the session that dispatched it. Only the question "does
 * another session hold this folder" changes; registering and releasing still
 * use this process's own owner, so a worker can never claim or release a root
 * as its dispatcher.
 */
export function adoptDevRootOwner(owner: string): void {
	actingFor = owner;
}

function registryPath(): string {
	return path.join(pancodeStateDir(), "extension-dev-roots.json");
}

function isNullableString(value: unknown): value is string | null {
	return typeof value === "string" || value === null;
}

function parseRecord(entry: unknown): DevRootRecord | null {
	if (!isRecord(entry)) return null;
	const { owner, host, env, pid, birthToken, pidNs, bootId, registeredAt } = entry;
	if (
		typeof owner !== "string" ||
		typeof host !== "string" ||
		host.length === 0 ||
		typeof pid !== "number" ||
		!Number.isInteger(pid) ||
		pid <= 0 ||
		!isNullableString(birthToken) ||
		!isNullableString(pidNs) ||
		!isNullableString(bootId) ||
		typeof registeredAt !== "string"
	)
		return null;
	if (env !== undefined && (typeof env !== "string" || env.length === 0)) return null;
	return {
		owner,
		host,
		...(env !== undefined ? { env } : {}),
		pid,
		birthToken,
		pidNs,
		bootId,
		registeredAt,
	};
}

function readRegistry(file: string): DevRootFile {
	const empty: DevRootFile = { version: 1, roots: {} };
	if (!existsSync(file)) return empty;
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(file, "utf8"));
	} catch {
		// An unreadable registry names no owner, so it restricts nobody; the next write replaces it.
		return empty;
	}
	if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.roots)) return empty;
	const roots: Record<string, DevRootRecord> = {};
	for (const [root, entry] of Object.entries(parsed.roots)) {
		const record = parseRecord(entry);
		if (record !== null) roots[root] = record;
	}
	return { version: 1, roots };
}

function liveRoots(file: DevRootFile): Record<string, DevRootRecord> {
	// Keep "unknown" owners (another host or an invisible pid namespace) so shared state dirs do not lose claims.
	return Object.fromEntries(Object.entries(file.roots).filter(([, record]) => ownerState(record) !== "gone"));
}

/**
 * Claim a dev folder for this session. Refuses, naming the holder, when another
 * live session registered it first. Registering again is idempotent.
 */
export function registerDevRoot(root: string): { ok: true } | { ok: false; heldBy: DevRootRecord } {
	const key = canonicalizeExistingPath(root);
	const file = registryPath();
	return withStateFileLockSync(file, () => {
		const roots = liveRoots(readRegistry(file));
		const held = roots[key];
		if (held !== undefined && held.owner !== OWNER) return { ok: false as const, heldBy: held };
		roots[key] = {
			owner: OWNER,
			...ownerIdentity(),
			registeredAt: held?.registeredAt ?? new Date().toISOString(),
		};
		safeResourceWrite(file, `${JSON.stringify({ version: 1, roots }, null, 2)}\n`, {
			encoding: "utf8",
			durable: false,
		});
		return { ok: true as const };
	});
}

/** Drop this session's claims, for one folder or all of them. */
export function releaseDevRoots(root?: string): void {
	const file = registryPath();
	if (!existsSync(file)) return;
	const key = root === undefined ? undefined : canonicalizeExistingPath(root);
	withStateFileLockSync(file, () => {
		const roots = liveRoots(readRegistry(file));
		for (const [candidate, record] of Object.entries(roots))
			if (record.owner === OWNER && (key === undefined || candidate === key)) delete roots[candidate];
		safeResourceWrite(file, `${JSON.stringify({ version: 1, roots }, null, 2)}\n`, {
			encoding: "utf8",
			durable: false,
		});
	});
}

/** Every folder a live session other than the one this process acts for holds. Never throws: an unreadable registry holds nothing. */
export function devRootsHeldByOthers(): Array<{ root: string; holder: DevRootRecord }> {
	try {
		const file = registryPath();
		if (!existsSync(file)) return [];
		return Object.entries(liveRoots(readRegistry(file)))
			.filter(([, record]) => record.owner !== actingFor)
			.map(([root, holder]) => ({ root, holder }));
	} catch {
		// The state directory could not be resolved; nothing is registered that this process can see.
		return [];
	}
}
