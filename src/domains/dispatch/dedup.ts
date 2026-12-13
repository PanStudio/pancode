// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Dispatch duplicate guard, packaged as a middleware hook registration.
 *
 * Replaces the registry's former inline dispatchDuplicateBlock /
 * rememberSuccessfulDispatch pair. Within one user turn, a dispatch whose
 * normalized fingerprint already completed successfully is blocked so the
 * model reuses the existing receipt instead of re-running the fleet step.
 * Orchestrator-only: workers never register the dispatch tool.
 */

import { canonicalJson } from "../../core/canonical-json.js";
import { ToolNames } from "../../core/tool-names.js";
import { asRecord } from "../../core/type-guards.js";
import type { MiddlewareEffect, MiddlewareHookInput, MiddlewareHookRegistration } from "../middleware/index.js";

const DISPATCH_DEDUP_REGISTRATION_ID = "guard.dispatch-dedup";

/** Bounded turn-id memory, matching the loop guard's policy. */
const DISPATCH_GUARD_TURN_LIMIT = 32;
/** Standalone dispatch operation keys skipped by the duplicate guard (mirrors dispatch-arguments.ts). */
const STANDALONE_DISPATCH_KEYS = ["playbook", "from_scout", "apply_winner", "land", "discard"] as const;

export function createDispatchDedupRegistration(): { registration: MiddlewareHookRegistration } {
	const successfulDispatchesByTurn = new Map<string, Set<string>>();
	const permissionFailuresByTurn = new Map<string, Set<string>>();

	const remember = (turnId: string, fingerprint: string): void => {
		let seen = successfulDispatchesByTurn.get(turnId);
		if (!seen) {
			seen = new Set<string>();
			successfulDispatchesByTurn.set(turnId, seen);
			while (successfulDispatchesByTurn.size > DISPATCH_GUARD_TURN_LIMIT) {
				const oldest = successfulDispatchesByTurn.keys().next().value;
				if (typeof oldest !== "string") break;
				successfulDispatchesByTurn.delete(oldest);
			}
		}
		seen.add(fingerprint);
	};

	return {
		registration: {
			id: DISPATCH_DEDUP_REGISTRATION_ID,
			description: "blocks re-running a dispatch that already completed successfully in this user turn",
			hooks: ["before_tool", "after_tool"],
			evidence: "match:completed-dispatch@user-turn",
			toolNames: [ToolNames.Dispatch],
			evaluate(input): ReadonlyArray<MiddlewareEffect> {
				if (input.turnId === undefined || input.metadata?.origin === "harness") return [];
				// CLB-5: remember only attested terminal permission failures. Exact arguments
				// leave a changed task, scope or route available to recover deliberately.
				const permissionKey = canonicalJson(input.toolArgs ?? {});
				if (input.hook === "before_tool" && permissionFailuresByTurn.get(input.turnId)?.has(permissionKey)) {
					return [
						{
							kind: "block_tool",
							severity: "hard-block",
							reason:
								"dispatch duplicate blocked: this exact dispatch already failed with permission_required in this user turn. Its execute approval route is unavailable; change the authorized scope or route before dispatching again.",
						},
					];
				}
				if (input.hook === "after_tool") {
					const runs = input.toolResultDetails?.runs;
					if (
						Array.isArray(runs) &&
						runs.length > 0 &&
						runs.every((run) => {
							const row = asRecord(run);
							return (
								row?.outcome === "failed" &&
								typeof row.outcomeDetail === "string" &&
								/^permission_required(?:;|$)/u.test(row.outcomeDetail)
							);
						})
					) {
						let seen = permissionFailuresByTurn.get(input.turnId);
						if (!seen) {
							seen = new Set();
							permissionFailuresByTurn.set(input.turnId, seen);
						}
						seen.add(permissionKey);
						while (permissionFailuresByTurn.size > DISPATCH_GUARD_TURN_LIMIT)
							permissionFailuresByTurn.delete(permissionFailuresByTurn.keys().next().value as string);
					}
				}
				const fingerprint = dispatchFingerprint(input.toolArgs);
				if (fingerprint === null) return [];
				if (input.hook === "before_tool") {
					const seen = successfulDispatchesByTurn.get(input.turnId);
					if (!seen?.has(fingerprint)) return [];
					const summary = formatDispatchDuplicateSummary(input.toolArgs);
					return [
						{
							kind: "block_tool",
							reason:
								`dispatch duplicate blocked: ${summary} already completed successfully in this user turn. ` +
								`Use the existing dispatch result to answer instead of repeating the same fleet dispatch.`,
							severity: "hard-block",
						},
					];
				}
				if (input.metadata?.resultKind !== "ok") return [];
				if (input.toolResultDetails?.detached === true) return [];
				const runs = input.toolResultDetails?.runs;
				if (!Array.isArray(runs) || runs.length === 0 || !runs.every((run) => asRecord(run)?.exitCode === 0)) {
					return [];
				}
				remember(input.turnId, fingerprint);
				return [];
			},
		},
	};
}

function isStandaloneDispatch(record: Record<string, unknown>): boolean {
	if (record.list === true || record.detach === true) return true;
	return STANDALONE_DISPATCH_KEYS.some((key) => record[key] !== undefined);
}

/** Host-generated argument keys injected by dispatch admission (`__pancode_resolved_dispatch_plan`, etc.). */
const HOST_GENERATED_ARG_PREFIX = "__pancode_";

function stripHostGeneratedArgs(record: Record<string, unknown>): Record<string, unknown> {
	const stripped: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(record)) {
		if (key.startsWith(HOST_GENERATED_ARG_PREFIX)) continue;
		stripped[key] = value;
	}
	return stripped;
}

function dispatchFingerprint(args: MiddlewareHookInput["toolArgs"]): string | null {
	const record = asRecord(args);
	if (record === null || isStandaloneDispatch(record)) return null;
	const hasTask = stringValue(record.task) !== null;
	const hasTasks = Array.isArray(record.tasks) && record.tasks.length > 0;
	if (!hasTask && !hasTasks) return null;
	// Exclude host-added admission keys whose route forecasts drift with route history so identical repeats match.
	return canonicalJson(stripHostGeneratedArgs(record));
}

function formatDispatchDuplicateSummary(args: MiddlewareHookInput["toolArgs"]): string {
	const record = asRecord(args);
	if (record === null) return "that dispatch";
	if (Array.isArray(record.tasks) && record.tasks.length > 0) {
		if (record.tasks.length > 1) return `${record.tasks.length} tasks`;
		const first = record.tasks[0];
		const firstRecord = asRecord(first);
		const agent = stringValue(firstRecord?.agent) ?? stringValue(record.agent) ?? "default";
		const task = stringValue(firstRecord !== null ? firstRecord.task : first) ?? "";
		return `agent=${agent} task=${JSON.stringify(truncateTaskSummary(task))}`;
	}
	const agent = stringValue(record.agent) ?? "default";
	const task = stringValue(record.task) ?? "";
	return `agent=${agent} task=${JSON.stringify(truncateTaskSummary(task))}`;
}

function truncateTaskSummary(task: string): string {
	return task.length > 80 ? `${task.slice(0, 77)}...` : task;
}

function stringValue(value: unknown): string | null {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}
