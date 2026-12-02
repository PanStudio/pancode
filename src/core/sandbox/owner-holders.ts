// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readFileSync, renameSync } from "node:fs";
import { type OwnerIdentity, ownerState } from "../process-identity.js";
import { safeResourceWrite } from "../safe-resource-write.js";

/** Map from managed host path to the live process identities holding it. */
export type OwnerHolders = Record<string, OwnerIdentity[]>;

function isNullableString(value: unknown): value is string | null {
	return typeof value === "string" || value === null;
}

function isOwnerIdentity(value: unknown): value is OwnerIdentity {
	if (typeof value !== "object" || value === null) return false;
	if (!("host" in value) || !("pid" in value) || !("birthToken" in value) || !("pidNs" in value) || !("bootId" in value))
		return false;
	return (
		typeof value.host === "string" &&
		typeof value.pid === "number" &&
		Number.isInteger(value.pid) &&
		value.pid > 0 &&
		isNullableString(value.birthToken) &&
		isNullableString(value.pidNs) &&
		isNullableString(value.bootId)
	);
}

/** Unknown state (another host on shared NFS, or an invisible PID namespace) counts as live and is never reaped. */
export function isHolderLive(holder: OwnerIdentity): boolean {
	return ownerState(holder) !== "gone";
}

function isErrnoCode(error: unknown, code: string): boolean {
	return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

export function readOwnerHolders(recordPath: string): OwnerHolders | "corrupt" {
	let raw: string;
	try {
		raw = readFileSync(recordPath, "utf8");
	} catch (error) {
		if (isErrnoCode(error, "ENOENT")) return {};
		// Present but unreadable record: fail closed so live holders are never overwritten or dropped.
		return "corrupt";
	}
	try {
		const parsed: unknown = JSON.parse(raw);
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return "corrupt";
		const holders: OwnerHolders = {};
		for (const [entryPath, entries] of Object.entries(parsed)) {
			if (!Array.isArray(entries) || !entries.every(isOwnerIdentity)) return "corrupt";
			if (entries.length > 0) holders[entryPath] = entries;
		}
		return holders;
	} catch {
		// Present but unparseable record: fail closed so live holders are never overwritten or dropped.
		return "corrupt";
	}
}

export function writeOwnerHolders(recordPath: string, holders: OwnerHolders): void {
	safeResourceWrite(recordPath, `${JSON.stringify(holders, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
}

/**
 * Rename an unreadable or unparseable holder record to a sibling backup under the state file lock (never deleting it)
 * so later bwrap launches can record holds again without touching any pre-existing paths.
 */
export function moveCorruptRecordAside(recordPath: string): boolean {
	try {
		renameSync(recordPath, `${recordPath}.corrupt-${Date.now()}`);
		return true;
	} catch {
		// Leave the record alone if renaming fails; callers fail closed without overwriting or deleting it.
		return false;
	}
}
