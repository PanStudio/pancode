// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { sha256Hex } from "../../core/hash.js";
import type { ObservationSourceUnit } from "../memory/index.js";
import type { SessionEntry } from "./entries.js";
import { payloadObject, projectMessage } from "./message-projection.js";

const digest = (value: unknown) => sha256Hex(JSON.stringify(value));
const object = (value: unknown): Record<string, unknown> => payloadObject(value) ?? {};

/**
 * Session supplies immutable source bytes; no memory policy or destructive cut
 * here. Every message goes through the canonical reasoning-free projection, so
 * a supported payload shape keeps its exact meaning and an unsupported one
 * marks its unit incomplete instead of claiming coverage it cannot back.
 */
export function observationSourceUnits(entries: readonly SessionEntry[]): ObservationSourceUnit[] {
	const units: ObservationSourceUnit[] = [];
	let refs: string[] = [];
	let messages: { role: string; material: Record<string, unknown> }[] = [];
	let pending = new Set<string>();
	let calls = new Set<string>();
	let successes: string[] = [];
	let complete = true;
	const flush = () => {
		if (!refs.length) return;
		const closed = complete && pending.size === 0 && calls.size === 1 && messages.length === refs.length;
		units.push({
			refs,
			digest: digest(closed ? [refs, messages] : refs),
			messages: closed ? messages : [],
			toolCallIds: [...calls],
			successfulResultRefs: successes,
			complete: complete && pending.size === 0,
		});
		refs = [];
		messages = [];
		pending = new Set();
		calls = new Set();
		successes = [];
		complete = true;
	};
	for (const entry of entries) {
		if (entry.kind === "compactionSummary") {
			flush();
			continue;
		}
		if (entry.kind === "bashExecution" && entry.excludeFromContext) continue;
		if (
			entry.kind !== "message" &&
			entry.kind !== "bashExecution" &&
			entry.kind !== "branchSummary" &&
			entry.kind !== "skillActivation"
		)
			continue;
		if (entry.kind !== "message") {
			// Skill and branch context is protected elsewhere and never observation-covered.
			if (entry.kind === "skillActivation" || entry.kind === "branchSummary") complete = false;
			if (entry.kind === "bashExecution" && (entry.cancelled || entry.truncated)) complete = false;
			refs.push(entry.turnId);
			if (pending.size === 0) flush();
			continue;
		}
		const projection = projectMessage(entry);
		if (projection === null) continue;
		const payload = object(entry.payload);
		if (
			(entry.role === "user" || entry.role === "assistant") &&
			pending.size > 0 &&
			(entry.role === "user" || projection.calls.length === 0)
		)
			flush();
		if (!projection.complete) complete = false;
		for (const call of projection.calls) {
			calls.add(call);
			pending.add(call);
		}
		if (entry.role === "tool_result") {
			if (projection.resolves === null || !pending.delete(projection.resolves)) complete = false;
			const result = object(object(projection.material).result);
			const details = object(result.details);
			if (
				payload.outcome === "ok" &&
				payload.isError !== true &&
				result.isError !== true &&
				(details.kind === undefined || details.kind === "ok") &&
				(details.outcome === undefined || details.outcome === "success") &&
				(details.exitCode === undefined || details.exitCode === 0)
			)
				successes.push(entry.turnId);
			// A tool that bounded its own output (a ranged or capped read, bounded
			// shell output) still gave the actor exactly this text, and the ledger
			// holds that text: the unit is complete as the actor saw it. Coverage
			// means the source was supplied, not that the tool showed a whole file.
		}
		refs.push(entry.turnId);
		if (entry.role === "assistant" || entry.role === "tool_call" || entry.role === "tool_result")
			messages.push({ role: entry.role, material: projection.material });
		if (pending.size === 0) flush();
	}
	flush();
	return units;
}

export function observationCheckpoint(entries: readonly SessionEntry[]): { id: string; digest: string } | null {
	const entry = [...entries].reverse().find((entry) => entry.kind === "compactionSummary");
	return entry?.kind === "compactionSummary" ? { id: entry.turnId, digest: digest(entry.summary) } : null;
}
