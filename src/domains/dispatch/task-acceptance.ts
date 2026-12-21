// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { parseDuration } from "../../core/duration.js";
import { isJsPackageManager } from "../../core/js-toolchain.js";
import { packageDeclaredCheck } from "../../tools/verify/catalog.js";
import { discoverDeclaredChecksAtRoot, discoverDeclaredProjectEntriesAtRoot } from "../../tools/verify/scripts.js";
import type { UserTaskAcceptance } from "../user-tasks/acceptance.js";
import { normalizeIntentExpectedOutputs, normalizeIntentVerification } from "./intent.js";

/**
 * An operator acceptance flag the project cannot honor: an unknown check id, a
 * bad timeout, or an invalid expected output. A check catalog that cannot be
 * read or parsed throws a plain `Error` instead.
 */
export class TaskAcceptanceError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "TaskAcceptanceError";
	}
}

/** Operator flags use the same bounds and normalization as dispatch intent. */
export function acceptanceFromTaskFlags(
	cwd: string,
	expectedOutputs: string[],
	verify: string[],
): UserTaskAcceptance | undefined {
	if (expectedOutputs.length === 0 && verify.length === 0) return undefined;
	const discovery = discoverDeclaredChecksAtRoot(cwd, undefined);
	if (!discovery.ok) throw new Error(discovery.reason);
	const checks = new Map(
		discovery.sources.flatMap((source) => source.checks.map((check) => [check.id, check] as const)),
	);
	for (const entry of discoverDeclaredProjectEntriesAtRoot(cwd)) {
		if (entry.kind === "package-script" && !checks.has(entry.id)) {
			const head = entry.command[0];
			const manager = head !== undefined && isJsPackageManager(head) ? head : "npm";
			checks.set(entry.id, packageDeclaredCheck(entry.id, entry.path, ".", [], manager));
		}
	}
	const verification = verify.map((value) => {
		const suffix = checks.has(value) ? null : /^(.*):(\d+(?:\.\d+)?(?:ms|s|m|h)?)$/u.exec(value);
		const check = suffix?.[1] ?? value;
		// A skipped declaration file may hold the id, so the lookup is incomplete, not the flag invalid.
		if (!checks.has(check) && (discovery.diagnostics?.length ?? 0) > 0)
			throw new Error(
				`Cannot resolve verification check '${check}': check discovery skipped a declaration file. ${(discovery.diagnostics ?? []).join(" ")}`,
			);
		if (!checks.has(check))
			throw new TaskAcceptanceError(
				`Unknown verification check '${check}'. Known ids: ${[...checks.keys()].sort().join(", ") || "(none)"}`,
			);
		if (suffix === null) return { check };
		const duration = parseDuration(suffix[2] ?? "", { bareUnit: "ms" });
		if (!duration.ok) throw new TaskAcceptanceError(`Invalid verification timeout in '${value}': ${duration.message}`);
		return { check, timeout_ms: duration.ms };
	});
	const outputs = normalizeIntentExpectedOutputs(expectedOutputs);
	if (!Array.isArray(outputs)) throw new TaskAcceptanceError(outputs.ok ? "invalid expected outputs" : outputs.message);
	const normalized = normalizeIntentVerification(verification, checks);
	if (!Array.isArray(normalized))
		throw new TaskAcceptanceError(normalized.ok ? "invalid verification" : normalized.message);
	return { expectedOutputs: outputs, verification: normalized };
}
