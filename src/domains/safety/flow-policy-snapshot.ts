// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The last approved information-flow section of a workspace's project safety
 * policy, kept beside the trust record. The trust store pins only a hash, so
 * when an unapproved edit changes or deletes a source rule the approved rules
 * would otherwise vanish for files not yet read. The snapshot is written only
 * from a policy whose trust verdict is `trusted`, and it is believed only when
 * the trust record still approves exactly the (path, hash) it names: a
 * standalone JSON file approves nothing by itself.
 *
 * Absent, unreadable and invalid are distinct. A workspace that never
 * approved a flow section has no snapshot and keeps its baseline. A snapshot
 * that exists but cannot be used is a provenance failure the policy engine
 * must refuse on, never a quiet fallback to fewer rules.
 */
import { lstatSync, readFileSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { startedUnderPancodeAgent } from "../../core/agent-environment.js";
import { sha256Hex } from "../../core/hash.js";
import { canonicalizePath } from "../../core/path-canonical.js";
import { pancodeProjectRoot, projectLookupDirs } from "../../core/project-root.js";
import { safeResourceWrite } from "../../core/safe-resource-write.js";
import { withStateFileLockSync } from "../../core/state-file-lock.js";
import { isRecord } from "../../core/type-guards.js";
import { unreadLinkError } from "../../core/unread-links.js";
import {
	hasProjectSurfaceTrust,
	projectSurfaceTrust,
	safetySurfaceTrustHash,
	workspaceTrustDirectory,
} from "../../core/workspace-trust.js";
import { pancodeStateDir, stateRootRemoved } from "../../core/xdg.js";
import type { InformationFlowPolicyInput } from "./information-flow.js";
import { loadProjectSafetyPolicy } from "./project-policy.js";

export interface ApprovedFlowPolicy {
	readonly policyHash: string;
	readonly informationFlow: InformationFlowPolicyInput;
}

type ApprovedFlowPolicyRecall =
	| { readonly kind: "absent" }
	| { readonly kind: "approved"; readonly approved: ApprovedFlowPolicy }
	| { readonly kind: "unavailable"; readonly reason: string };

interface SnapshotRecord {
	version: 1;
	workspaceRoot: string;
	/** Canonical path of the approved safety.yaml, part of the trust digest. */
	policyPath: string;
	policyHash: string;
	informationFlow: InformationFlowPolicyInput;
}

function canonicalDir(dir: string): string {
	return canonicalizePath(resolve(dir)) ?? resolve(dir);
}

function snapshotRoot(dir: string): string {
	return pancodeProjectRoot(canonicalDir(dir), "safety.yaml");
}

function snapshotPath(canonicalRoot: string): string {
	return join(workspaceTrustDirectory(), `${sha256Hex(canonicalRoot)}.flow.json`);
}

function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isStringMap(value: unknown): value is Record<string, string> {
	return isRecord(value) && Object.values(value).every((item) => typeof item === "string");
}

function isFlowMcpBinding(value: unknown): boolean {
	if (!isRecord(value)) return false;
	if (typeof value.url === "string") {
		return value.command === undefined && value.args === undefined && value.cwd === undefined && value.env === undefined;
	}
	return (
		value.url === undefined &&
		typeof value.command === "string" &&
		isStringArray(value.args) &&
		(value.cwd === undefined || typeof value.cwd === "string") &&
		(value.env === undefined || isStringMap(value.env))
	);
}

function isFlowInput(value: unknown): value is InformationFlowPolicyInput {
	if (!isRecord(value) || !isRecord(value.groups) || !isRecord(value.connections) || !isRecord(value.mcp)) return false;
	if (!Array.isArray(value.sources)) return false;
	if (!Object.values(value.groups).every(isStringArray)) return false;
	if (
		!Object.values(value.connections).every(
			(t) => isRecord(t) && typeof t.runtime === "string" && typeof t.endpoint === "string",
		)
	)
		return false;
	if (!Object.values(value.mcp).every(isFlowMcpBinding)) return false;
	return value.sources.every(
		(rule) =>
			isRecord(rule) &&
			typeof rule.id === "string" &&
			isStringArray(rule.paths) &&
			isStringArray(rule.tools) &&
			isStringArray(rule.recipients),
	);
}

/**
 * The approved snapshot for a workspace: absent, approved by the trust record, or unavailable with the reason.
 * `cwd` may be any directory inside the project.
 */
export function recallApprovedFlowPolicy(cwd: string, policyPath?: string): ApprovedFlowPolicyRecall {
	const root = snapshotRoot(cwd);
	if (!hasProjectSurfaceTrust(root, "safety")) return { kind: "absent" };
	const file = snapshotPath(root);
	const defaultPolicyFile = policyPath ?? join(root, ".pancode", "safety.yaml");
	let text: string;
	try {
		text = readFileSync(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "absent" };
		return { kind: "unavailable", reason: `approved information-flow snapshot ${file} cannot be read` };
	}
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		return {
			kind: "unavailable",
			reason: `approved information-flow snapshot ${file} is not valid JSON; edit ${defaultPolicyFile}, re-approve with pancode config trust safety, and restart`,
		};
	}
	if (
		!isRecord(raw) ||
		raw.version !== 1 ||
		raw.workspaceRoot !== root ||
		typeof raw.policyPath !== "string" ||
		typeof raw.policyHash !== "string" ||
		!isFlowInput(raw.informationFlow)
	) {
		const rawPolicyPath =
			isRecord(raw) && typeof raw.policyPath === "string" && raw.policyPath.length > 0 && !/\p{Cc}/u.test(raw.policyPath)
				? raw.policyPath
				: defaultPolicyFile;
		const policyFile = policyPath ?? rawPolicyPath;
		return {
			kind: "unavailable",
			reason: `approved information-flow snapshot ${file} cannot be read by this build (unexpected shape); edit ${policyFile}, re-approve with pancode config trust safety, and restart`,
		};
	}
	// The trust record, not this file, says what the operator approved.
	const verdict = projectSurfaceTrust(root, "safety", safetySurfaceTrustHash(raw.policyPath, raw.policyHash));
	if (verdict !== "trusted") {
		return {
			kind: "unavailable",
			reason: `approved information-flow snapshot ${file} names a safety policy the trust record does not approve (${verdict}); re-approve with pancode config trust safety`,
		};
	}
	return { kind: "approved", approved: { policyHash: raw.policyHash, informationFlow: raw.informationFlow } };
}

function unlinkSnapshot(dir: string): string | null {
	const file = snapshotPath(dir);
	try {
		unlinkSync(file);
		return null;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		const detail = error instanceof Error ? error.message : String(error);
		return `stale approved information-flow snapshot ${file} could not be removed (${detail})`;
	}
}

/**
 * Remove snapshots for lookup directories strictly nearer than the active policy `root`.
 * Only directories where `.pancode/safety.yaml` is confirmed absent are cleared, because a policy that cannot be
 * reached is not a deleted one.
 */
function clearStaleNestedSnapshots(start: string, root: string): string | null {
	let firstError: string | null = null;
	for (const dir of projectLookupDirs(start)) {
		if (dir === root) break;
		if (unreadLinkError(join(dir, ".pancode", "safety.yaml")) !== null) continue;
		try {
			lstatSync(join(dir, ".pancode", "safety.yaml"));
			continue;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "ENOENT" && code !== "ENOTDIR") continue;
		}
		const error = unlinkSnapshot(dir);
		if (error !== null && firstError === null) firstError = error;
	}
	return firstError;
}

/**
 * Drop the snapshot when an approved policy no longer carries any source rule,
 * so a later unapproved edit cannot resurrect rules the operator removed.
 * Clears stale snapshots strictly nearer than the active policy root along with
 * the root's own snapshot, leaving ancestors above the active root alone.
 * Returns the first failure reason when a stale snapshot could not be removed.
 */
export function forgetApprovedFlowPolicy(cwd: string): string | null {
	// A nested process started under a PanCode agent reads config/workspace-trust read-only and never mutates it.
	if (startedUnderPancodeAgent()) return null;
	const start = canonicalDir(cwd);
	const root = pancodeProjectRoot(start, "safety.yaml");
	const nestedError = clearStaleNestedSnapshots(start, root);
	const rootError = unlinkSnapshot(root);
	return nestedError ?? rootError;
}

/**
 * Record the flow section of a policy the operator approved. Idempotent for
 * the same hash. `cwd` may be any directory inside the project. Also clears
 * stale snapshots strictly nearer than the active policy root before returning
 * or writing, and returns the failure reason when writing or cleanup fails; the
 * caller must then withhold the durable protection it promises.
 */
export function rememberApprovedFlowPolicy(
	cwd: string,
	policyPath: string,
	policyHash: string,
	informationFlow: InformationFlowPolicyInput,
): string | null {
	// A nested process started under a PanCode agent reads config/workspace-trust read-only and never writes it.
	if (startedUnderPancodeAgent()) return null;
	const start = canonicalDir(cwd);
	const root = pancodeProjectRoot(start, "safety.yaml");
	const cleanupError = clearStaleNestedSnapshots(start, root);
	const existing = recallApprovedFlowPolicy(root);
	if (existing.kind === "approved" && existing.approved.policyHash === policyHash) return cleanupError;
	if (stateRootRemoved()) return "PanCode state was removed; the approved information-flow snapshot cannot be written";
	try {
		pancodeStateDir();
		withStateFileLockSync(snapshotPath(root), () => {
			if (stateRootRemoved()) throw new Error("PanCode state was removed");
			const record: SnapshotRecord = { version: 1, workspaceRoot: root, policyPath, policyHash, informationFlow };
			safeResourceWrite(snapshotPath(root), `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
		});
		return cleanupError;
	} catch (error) {
		return `approved information-flow snapshot could not be written (${error instanceof Error ? error.message : String(error)})`;
	}
}

/** Rules the running policy would hold: the file's, the approved snapshot's, or an unknown set when either cannot be read. */
export function projectDeclaresFlowRules(cwd: string): boolean {
	const policy = loadProjectSafetyPolicy(cwd);
	if (policy.path === null) return false;
	if (!policy.valid || (policy.informationFlow.sources?.length ?? 0) > 0) return true;
	const recalled = recallApprovedFlowPolicy(cwd);
	if (recalled.kind === "unavailable") return true;
	return recalled.kind === "approved" && (recalled.approved.informationFlow.sources?.length ?? 0) > 0;
}
