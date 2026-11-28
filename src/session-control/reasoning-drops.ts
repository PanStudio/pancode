// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { asRecord } from "../core/type-guards.js";

/**
 * Pi's assistant diagnostics that list reasoning a provider withheld from the request, by diagnostic type. Pi leaves
 * OpenAI's `turn_boundary` removals out, since earlier models drop every earlier turn's reasoning by design.
 */
const DROP_KINDS = {
	openai_input_transformations: {
		provider: "OpenAI",
		droppedType: "reasoning",
		noun: ["earlier reasoning item", "earlier reasoning items"],
	},
	anthropic_input_transformations: {
		provider: "Anthropic",
		droppedType: "thinking_dropped",
		noun: ["earlier thinking block", "earlier thinking blocks"],
	},
} as const;

type DropKind = (typeof DROP_KINDS)[keyof typeof DROP_KINDS];

/** The reasoning one request lost that no earlier response on the branch reported (C124, R07). */
export interface ReasoningDrops {
	kind: DropKind;
	count: number;
	/** The new removals' reasons, in the provider's spelling, each once. */
	reasons: string[];
}

/**
 * Each removal a message's diagnostics report, keyed by the provider's item id (OpenAI) or input path (Anthropic). A
 * provider reports a removal again on every later request that replays the item, so the key is what tells a new loss
 * from a repeated one; a removal with neither keeps its position, as the list only grows while the prefix holds.
 */
function reportedRemovals(diagnostics: unknown): Array<{ kind: DropKind; key: string; reason: string | undefined }> {
	if (!Array.isArray(diagnostics)) return [];
	return diagnostics.flatMap((value) => {
		const diagnostic = asRecord(value);
		const type = diagnostic?.type;
		if (typeof type !== "string" || !Object.hasOwn(DROP_KINDS, type)) return [];
		const kind = DROP_KINDS[type as keyof typeof DROP_KINDS];
		const transformations = asRecord(diagnostic?.details)?.transformations;
		if (!Array.isArray(transformations)) return [];
		return transformations.flatMap((entry, index) => {
			const transformation = asRecord(entry);
			if (transformation?.type !== kind.droppedType) return [];
			if (transformation.action !== undefined && transformation.action !== "removed") return [];
			if (transformation.reason === "turn_boundary") return [];
			const id = transformation.id ?? transformation.path;
			return [
				{
					kind,
					key: `${type}:${typeof id === "string" ? id : `#${index}`}`,
					reason: typeof transformation.reason === "string" ? transformation.reason : undefined,
				},
			];
		});
	});
}

/** The removals `diagnostics` reports that none of `earlier` (earlier assistant diagnostics on the branch) did. */
export function newReasoningDrops(diagnostics: unknown, earlier: Iterable<unknown>): ReasoningDrops | undefined {
	const current = reportedRemovals(diagnostics);
	if (current.length === 0) return undefined;
	const seen = new Set<string>();
	for (const previous of earlier) for (const removal of reportedRemovals(previous)) seen.add(removal.key);
	const first = current.find((removal) => !seen.has(removal.key));
	if (first === undefined) return undefined;
	const fresh = current.filter((removal) => !seen.has(removal.key) && removal.kind === first.kind);
	const reasons = [...new Set(fresh.flatMap((removal) => (removal.reason === undefined ? [] : [removal.reason])))];
	return { kind: first.kind, count: fresh.length, reasons };
}

/** "OpenAI dropped 2 earlier reasoning items from this request (prefix_mismatch); the model answered without them." */
export function reasoningDropNotice(drops: ReasoningDrops): string {
	const one = drops.count === 1;
	const reasons = drops.reasons.length > 0 ? ` (${drops.reasons.join(", ")})` : "";
	return `${drops.kind.provider} dropped ${drops.count} ${drops.kind.noun[one ? 0 : 1]} from this request${reasons}; the model answered without ${one ? "it" : "them"}.`;
}
