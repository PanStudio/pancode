// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { randomUUID } from "node:crypto";
import { isMemoryConsumptionReceipt, isMemoryId, OBSERVATION_MAX_BATCHES } from "../../core/memory-receipt.js";
import { ToolNames } from "../../core/tool-names.js";
import { effectiveToolCall } from "../../core/tool-surface.js";
import { isRecord } from "../../core/type-guards.js";
import { redactForMemoryRoute } from "../../lib/secrets/memory-route.js";
import { successfulShellReceipt, verifyRunPassed } from "./command-evidence.js";
import type { MemoryCompactionOffer, MemoryOfferInput, ObservationSource, ObservationSourceUnit } from "./contract.js";
import { observationDigest } from "./observations.js";
import { memoryTerms } from "./relevance.js";
import { shortText } from "./util.js";

interface Evidence {
	ref: string;
	key: string;
	text: string;
	succeeded: boolean;
}

const indexedTools = new Set<string>([
	ToolNames.Read,
	ToolNames.Grep,
	ToolNames.Find,
	ToolNames.Bash,
	ToolNames.Verify,
]);
const CACHE_LIMIT = 512;

function excerpt(text: string, limit: number): string {
	// Redact before clipping. A very large result supplies its tool and subject, not a potentially partial secret.
	if (text.length > 16_384) return "";
	return shortText(redactForMemoryRoute(text), limit);
}

function resultText(result: unknown): string {
	if (typeof result === "string") return result;
	if (!isRecord(result)) return "";
	if (Array.isArray(result.content)) {
		const parts = result.content
			.filter(
				(block): block is { type: "text"; text: string } =>
					isRecord(block) && block.type === "text" && typeof block.text === "string",
			)
			.map((block) => block.text);
		if (parts.length > 0) return parts.join("\n");
	}
	return typeof result.text === "string" ? result.text : "";
}

/** Only a closed, single exchange. Prose, parallel calls, chain receipts and unsupported material stay raw. */
function extract(unit: ObservationSourceUnit): Evidence | null {
	const callId = unit.toolCallIds[0];
	const rows = unit.messages;
	if (!callId || rows.length !== unit.refs.length) return null;
	let call: { name: string; args: unknown } | null = null;
	for (const [i, row] of rows.entries()) {
		const m = row.material;
		if (row.role === "tool_result") {
			const ref = unit.refs[i];
			if (
				!call ||
				i !== rows.length - 1 ||
				m.toolCallId !== callId ||
				!isMemoryId(ref) ||
				(m.toolName !== undefined && m.toolName !== call.name)
			)
				return null;
			const result = m.result;
			const details = isRecord(result) ? result.details : undefined;
			const { toolName, args } = effectiveToolCall(call.name, call.args, details);
			if (!indexedTools.has(toolName)) return null;
			const subject = args?.command ?? args?.check ?? args?.path ?? args?.pattern;
			const shown = resultText(result);
			const settled = unit.successfulResultRefs.includes(ref);
			const succeeded =
				toolName === ToolNames.Bash
					? successfulShellReceipt(settled, details)
					: toolName === ToolNames.Verify
						? verifyRunPassed(settled, details)
						: settled;
			const judgement = isRecord(details) && isRecord(details.judgement) ? details.judgement : undefined;
			const failed =
				m.outcome === "error" ||
				m.isError === true ||
				(isRecord(result) && result.isError === true) ||
				(isRecord(details) &&
					(details.kind === "error" ||
						details.aborted === true ||
						details.timedOut === true ||
						(typeof details.exitCode === "number" && details.exitCode !== 0) ||
						judgement?.execution === "failed" ||
						judgement?.validation === "failed"));
			const outcome = succeeded ? "succeeded" : failed ? "failed" : "not confirmed successful";
			// Key on model-visible content, not volatile per-call details (elapsedMs, observation budget counters).
			const visibleResult =
				isRecord(result) && (Array.isArray(result.content) || typeof result.text === "string")
					? { content: result.content, text: result.text, isError: result.isError }
					: result;
			return {
				ref,
				succeeded,
				key: observationDigest([call, toolName, visibleResult, m.outcome, m.isError, m.toolName]),
				text: [
					`${toolName}${typeof subject === "string" ? ` ${excerpt(subject, 180)}` : ""}: ${outcome}`,
					excerpt(shown, 220),
				]
					.filter(Boolean)
					.join("; "),
			};
		}
		let next: { name: string; args: unknown };
		if (row.role === "tool_call" && m.toolCallId === callId && typeof m.name === "string") {
			next = { name: m.name, args: m.args };
		} else if (
			row.role === "assistant" &&
			(!m.text || (typeof m.text === "string" && m.text.trim().length === 0)) &&
			Array.isArray(m.content)
		) {
			const blocks = m.content.filter(
				(block: unknown) =>
					!(isRecord(block) && block.type === "text" && typeof block.text === "string" && !block.text.trim()),
			);
			const block: unknown = blocks.length === 1 ? blocks[0] : null;
			if (!isRecord(block) || block.type !== "toolCall" || block.id !== callId || typeof block.name !== "string")
				return null;
			next = { name: block.name, args: block.arguments ?? block.args ?? block.input };
		} else return null;
		if (call && (call.name !== next.name || JSON.stringify(call.args) !== JSON.stringify(next.args))) return null;
		call = next;
	}
	return null;
}

/** The active ledger supplies membership on each read. Cached values hold no result bodies or raw arguments. */
export class ObservationIndex {
	#scope = "";
	#entries = new Map<string, Evidence | null>();

	clear(): void {
		this.#scope = "";
		this.#entries.clear();
	}

	bind(source: ObservationSource): void {
		const key = observationDigest([source.sessionId, source.branchAnchorTurnId, source.checkpoint]);
		if (this.#scope !== key) {
			this.clear();
			this.#scope = key;
		}
	}

	read(unit: ObservationSourceUnit): Evidence | null {
		if (!unit.complete || !unit.messages.length || unit.toolCallIds.length !== 1 || !unit.refs.every(isMemoryId))
			return null;
		const key = unit.digest;
		const cached = this.#entries.get(key);
		if (cached !== undefined) return cached;
		const value = extract(unit);
		if (this.#entries.size >= CACHE_LIMIT) this.#entries.delete(this.#entries.keys().next().value ?? "");
		this.#entries.set(key, value);
		return value;
	}
}

/** Bounded session evidence, never a lesson. A caller supplies only the capacity its primary results left unused. */
export function recallObservationEvidence(
	source: ObservationSource,
	query: string,
	remaining: { entries: number; tokens: number },
	index = new ObservationIndex(),
) {
	const terms = memoryTerms(query.slice(0, 4096)).slice(0, 64);
	if (
		!terms.length ||
		!Number.isSafeInteger(remaining.entries) ||
		!Number.isSafeInteger(remaining.tokens) ||
		remaining.entries <= 0 ||
		remaining.tokens <= 0
	)
		return [];
	index.bind(source);
	const candidates = [];
	const seen = new Set<string>();
	for (const unit of source.units.slice(-CACHE_LIMIT).reverse()) {
		const evidence = index.read(unit);
		if (!evidence || seen.has(evidence.text)) continue;
		seen.add(evidence.text);
		const words = new Set(memoryTerms(evidence.text));
		const score = terms.filter((term) => words.has(term)).length;
		if (!score) continue;
		const text = `- [${evidence.ref}] session tool evidence: ${JSON.stringify(evidence.text)}`;
		candidates.push({ source: "observation" as const, sessionId: source.sessionId, ref: evidence.ref, text, score });
	}
	const hits = [];
	let tokens = remaining.tokens;
	for (const hit of candidates.sort((a, b) => b.score - a.score)) {
		const cost = Math.ceil((hit.text.length + 1) / 4);
		if (cost > tokens) continue;
		hits.push(hit);
		tokens -= cost;
		if (hits.length >= remaining.entries) break;
	}
	return hits;
}

/** Substitute only byte-identical presentations of the same successful exchange within this actual fold. */
export function buildObservationOffer(
	input: MemoryOfferInput,
	current: ObservationSource,
	index: ObservationIndex,
	isCurrent: () => boolean,
): MemoryCompactionOffer | null {
	const { source } = input;
	if (
		source.sessionId !== current.sessionId ||
		source.branchAnchorTurnId !== current.branchAnchorTurnId ||
		source.checkpoint?.id !== current.checkpoint?.id ||
		source.checkpoint?.digest !== current.checkpoint?.digest
	)
		return null;
	index.bind(current);
	const active = new Map(current.units.map((unit) => [unit.digest, unit]));
	const first = new Map<string, number>();
	const groups = new Map<number, number[]>();
	for (const [position, unit] of source.units.entries()) {
		const live = active.get(unit.digest);
		if (
			!live?.complete ||
			!unit.complete ||
			!live.successfulResultRefs.length ||
			unit.refs.length !== live.refs.length ||
			!unit.refs.every((ref, i) => ref === live.refs[i])
		)
			continue;
		const evidence = index.read(live);
		if (!evidence?.succeeded) continue;
		const anchor = first.get(evidence.key);
		if (anchor === undefined) first.set(evidence.key, position);
		else {
			let list = groups.get(anchor);
			if (!list) {
				list = [];
				groups.set(anchor, list);
			}
			list.push(position);
		}
	}
	if (!groups.size) return null;
	// Keep only anchor groups whose byte-identical repeats save more characters than the anchor label costs.
	const serialized = new Map<number, string>();
	const keptAnchors = new Set<number>();
	const keptRepeats = new Map<number, { anchor: number; stub: string }>();
	for (const [anchor, positions] of groups) {
		if (keptRepeats.size >= OBSERVATION_MAX_BATCHES) break;
		const anchorUnit = source.units[anchor];
		if (!anchorUnit) continue;
		const anchorText = input.serialize(anchorUnit.refs);
		if (!anchorText) continue;
		const matches: { position: number; stub: string; saved: number }[] = [];
		for (const position of positions) {
			if (keptRepeats.size + matches.length >= OBSERVATION_MAX_BATCHES) break;
			const repeatUnit = source.units[position];
			if (!repeatUnit) continue;
			const repeatText = input.serialize(repeatUnit.refs);
			if (repeatText !== anchorText) continue;
			const stub = `[Exchange ${position + 1}: repeated exchange ${anchor + 1}, identical call and result.]`;
			if (stub.length < repeatText.length) matches.push({ position, stub, saved: repeatText.length - stub.length });
		}
		const headerCost = `[Exchange ${anchor + 1}]\n`.length;
		if (matches.reduce((sum, match) => sum + match.saved, 0) <= headerCost) continue;
		keptAnchors.add(anchor);
		serialized.set(anchor, anchorText);
		for (const match of matches) {
			keptRepeats.set(match.position, { anchor, stub: match.stub });
			serialized.set(match.position, anchorText);
		}
	}
	if (!keptRepeats.size) return null;
	const original: string[] = [];
	const proposed: string[] = [];
	const batches: { id: string; digest: string }[] = [];
	let pending: string[] = [];
	const flush = () => {
		if (!pending.length) return;
		const text = input.serialize(pending);
		if (text) {
			original.push(text);
			proposed.push(text);
		}
		pending = [];
	};
	for (const [i, unit] of source.units.entries()) {
		const repeat = keptRepeats.get(i);
		if (!repeat && !keptAnchors.has(i)) {
			pending.push(...unit.refs);
			continue;
		}
		flush();
		const text = serialized.get(i);
		if (!text) continue;
		original.push(text);
		if (!repeat) {
			proposed.push(`[Exchange ${i + 1}]\n${text}`);
		} else {
			proposed.push(repeat.stub);
			batches.push({ id: unit.digest, digest: observationDigest([source.units[repeat.anchor]?.digest, unit.digest]) });
		}
	}
	flush();
	const text = proposed.join("\n\n");
	// Splitting can change assistant-call deduplication or clipping annotations. Never substitute across that boundary.
	if (!batches.length || original.join("\n\n") !== input.ordinary || text.length >= input.ordinary.length) return null;
	const receipt = {
		version: 1,
		scope: { sessionId: source.sessionId, branchAnchorTurnId: source.branchAnchorTurnId },
		offerId: randomUUID(),
		batches,
		coverageDigest: observationDigest(batches),
		checkpoint: source.checkpoint,
	};
	return isMemoryConsumptionReceipt(receipt) ? { text, isCurrent, receipt } : null;
}
