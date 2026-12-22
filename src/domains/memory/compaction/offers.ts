// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { outputClampMargin } from "../../../engine/ai.js";
import type { codeReadSkeletons, SerializeConversationOptions, SessionEntry } from "../../session/index.js";
import { estimateAgentContextTokens, serializeConversation, TOOL_RESULT_MAX_CHARS } from "../../session/index.js";
import { buildTurnPrefixUserText, buildUserText } from "../compaction-prompts.js";
import type { MemoryCompactionOffer, MemoryOfferOutcome } from "../contract.js";
import { observationEvent, observationTracing, traceObservation } from "../observation-events.js";
import { buildUserMessage } from "./summary-stream.js";
import type { CompactInput, FoldScope } from "./types.js";

/** Floor for the per-message cap applied when a span only fits with user and assistant text clipped. */
export const MESSAGE_MIN_CHARS = 2000;

interface Serialized {
	text: string;
	previous: string;
	options: SerializeConversationOptions;
}

/** Output reserve bounded at half the summarizer window, matching `computeSummaryInputBudget`. */
function summaryOutputReserveRoom(summaryWindow: number, maxTokens: number | undefined, summaryRoom: number): number {
	return Math.min(maxTokens ?? summaryRoom, Math.floor(summaryWindow / 2));
}

/**
 * Target input token budget for a summary request, leaving output room,
 * clamp margin (when capped), and an 0.8 margin for chars/4 estimation drift.
 */
export function computeSummaryInputBudget(
	model: Pick<CompactInput["model"], "contextWindow" | "api">,
	maxTokens: number | undefined,
	summaryRoom: number,
	summaryOutputCap: number | undefined,
): number {
	const summaryWindow = model.contextWindow;
	if (!(summaryWindow > 0)) return 0;
	const clampMargin = summaryOutputCap !== undefined ? outputClampMargin(model.api) : 0;
	return Math.floor(
		(summaryWindow - summaryOutputReserveRoom(summaryWindow, maxTokens, summaryRoom) - clampMargin) * 0.8,
	);
}

/**
 * Hard input token ceiling enforced by `runSummaryRequest`:
 * `estimatedInput + Math.min(maxTokens ?? 1024, 1024) <= contextWindow`.
 */
export function summaryHardInputLimit(contextWindow: number, maxTokens: number | undefined): number {
	return contextWindow > 0 ? contextWindow - Math.min(maxTokens ?? 1024, 1024) : 0;
}

/** A slice cut before the assistant message that followed it still holds results a model call read. */
function assistantFollows(entries: ReadonlyArray<SessionEntry>, slice: ReadonlyArray<SessionEntry>): boolean {
	const last = slice.length > 0 ? entries.lastIndexOf(slice[slice.length - 1] as SessionEntry) : -1;
	if (last < 0) return false;
	for (let i = last + 1; i < entries.length; i++) {
		const entry = entries[i];
		if (entry?.kind === "message" && entry.role === "assistant") return true;
	}
	return false;
}

/** Serialize a history slice and its prior context under the supplied tool-result and message caps. */
export function serializeSummarySlice(
	entries: ReadonlyArray<SessionEntry>,
	slice: ReadonlyArray<SessionEntry>,
	previousEntries: ReadonlyArray<SessionEntry>,
	skeletons: Awaited<ReturnType<typeof codeReadSkeletons>>,
	toolResultMaxChars?: number,
	messageMaxChars?: number,
): Serialized {
	const caps = toolResultMaxChars === undefined ? {} : { toolResultMaxChars };
	const options: SerializeConversationOptions = {
		assistantFollows: assistantFollows(entries, slice),
		skeletons,
		...caps,
		...(messageMaxChars === undefined ? {} : { messageMaxChars }),
	};
	return {
		text: serializeConversation(slice, options),
		previous:
			previousEntries.length > 0
				? serializeConversation(previousEntries, {
						assistantFollows: assistantFollows(entries, previousEntries),
						skeletons,
						...caps,
					})
				: "",
		options,
	};
}

/** Memory's offers for one fold, and the summary texts they substitute into: issuing, choosing, declining, settling. */
export function createFoldOffers(
	{
		input,
		entries,
		systemPrompt,
		skeletons,
		maxTokens,
		summaryRoom,
		historyRoom,
		prefixRoom,
		activeRequest,
		firstKept,
	}: {
		input: CompactInput;
		entries: readonly SessionEntry[];
		systemPrompt: string;
		skeletons: Awaited<ReturnType<typeof codeReadSkeletons>>;
		maxTokens: number | undefined;
		summaryRoom: number;
		historyRoom: number | undefined;
		prefixRoom: number | undefined;
		activeRequest: string | undefined;
		firstKept: SessionEntry | null;
	},
	fold: FoldScope,
): {
	represent: (
		slice: readonly SessionEntry[],
		rawSlice: readonly SessionEntry[],
		previousEntries: readonly SessionEntry[],
		split: boolean,
	) => string;
	offersFailed: () => void;
} {
	// Every offer memory issued for this fold, chosen or declined: a fold that fails tells each of them, so a decline
	// from a failed attempt never settles at a later commit.
	const issuedOffers: MemoryCompactionOffer[] = [];
	// The hook is memory's bookkeeping. A throw from it must never stop the raw fallback or replace the summary's own
	// error, so it is swallowed here and its result ignored.
	const tellOffer = (offer: MemoryCompactionOffer, outcome: MemoryOfferOutcome): void => {
		try {
			offer.onOutcome?.(outcome);
		} catch {
			// Ignored: see above.
		}
	};
	// Once per fold: both concurrent split summaries fail when one does.
	let offersSettledFailed = false;
	const offersFailed = (): void => {
		if (offersSettledFailed) return;
		offersSettledFailed = true;
		for (const offer of issuedOffers) tellOffer(offer, { kind: "failed" });
	};
	// A summary request sees whole tool results when they fit the summarizer's
	// window beside its output room, else the largest per-result cap that fits,
	// never below TOOL_RESULT_MAX_CHARS. The fixed 2000-char cap kept only a long
	// read's opening even with the window nearly empty, so a checkpoint written
	// between two reads and the answer lost every value past it and the answer
	// filled the gap from the other file. The margin covers the chars/4 estimate
	// running under real tokenization of code. A capped summary on a small window
	// also leaves the room Pi's clamp keeps past the input: sized to the window's
	// edge, the wire cut its output below the budget the request names.
	const priceUserText = (userText: string): number =>
		estimateAgentContextTokens({ systemPrompt, messages: [buildUserMessage(userText)] });
	const summaryInputBudget = computeSummaryInputBudget(input.model, maxTokens, summaryRoom, input.summaryOutputCap);
	const serializeWithinBudget = (
		slice: readonly SessionEntry[],
		previousEntries: readonly SessionEntry[],
		build: (text: string, previous: string) => string,
	): Serialized => {
		const render = (toolResultMaxChars?: number, messageMaxChars?: number): Serialized =>
			serializeSummarySlice(entries, slice, previousEntries, skeletons, toolResultMaxChars, messageMaxChars);
		const capped = render();
		if (summaryInputBudget <= 0) return capped;
		const price = (serialized: Serialized) => priceUserText(build(serialized.text, serialized.previous));
		const whole = render(Number.POSITIVE_INFINITY);
		if (price(whole) <= summaryInputBudget) return whole;
		if ((whole.text === capped.text && whole.previous === capped.previous) || price(capped) >= summaryInputBudget) {
			// Smallest tool-result cap still does not fit: one oversized user or
			// assistant message would block every compaction, so clip message text
			// for the summarizer only, halving down to a floor.
			let messageMaxChars = capped.text.length;
			let clipped = capped;
			while (messageMaxChars > MESSAGE_MIN_CHARS) {
				messageMaxChars = Math.max(MESSAGE_MIN_CHARS, Math.floor(messageMaxChars / 2));
				clipped = render(undefined, messageMaxChars);
				if (price(clipped) <= summaryInputBudget) return clipped;
			}
			return clipped;
		}
		let fits = TOOL_RESULT_MAX_CHARS;
		let over = Math.max(whole.text.length, whole.previous.length);
		while (over - fits > 1) {
			const cap = Math.floor((fits + over) / 2);
			if (price(render(cap)) <= summaryInputBudget) fits = cap;
			else over = cap;
		}
		return render(fits);
	};
	const represent = (
		slice: readonly SessionEntry[],
		rawSlice: readonly SessionEntry[],
		previousEntries: readonly SessionEntry[],
		split: boolean,
	): string => {
		const buildWith = (text: string, previous: string) =>
			split
				? buildTurnPrefixUserText(text, input.instructions, previous, prefixRoom)
				: buildUserText(text, input.instructions, previous, activeRequest, historyRoom);
		const serialized = serializeWithinBudget(slice, previousEntries, buildWith);
		const ordinary = serialized.text;
		const build = (text: string) => buildWith(text, serialized.previous);
		const raw = build(ordinary);
		if (fold.memoryOffer !== null || input.offerMemory === undefined) return raw;
		let positions: Map<string, number> | undefined;
		let lastAssistant = -1;
		const offer = input.offerMemory(rawSlice, ordinary, (refs) => {
			if (!positions) {
				positions = new Map();
				for (const [i, entry] of slice.entries()) {
					positions.set(entry.turnId, i);
					if (entry.kind === "message" && entry.role === "assistant") lastAssistant = i;
				}
			}
			const part: SessionEntry[] = [];
			let last = -1;
			for (const ref of refs) {
				const i = positions.get(ref);
				if (i === undefined) continue;
				const entry = slice[i];
				if (entry) {
					part.push(entry);
					if (i > last) last = i;
				}
			}
			return serializeConversation(part, {
				...serialized.options,
				assistantFollows: serialized.options.assistantFollows === true || last < lastAssistant,
			});
		});
		if (offer) issuedOffers.push(offer);
		const declined = (reason: string, facts: Record<string, unknown> = {}) => {
			if (offer) tellOffer(offer, { kind: "declined", reason });
			observationEvent("offer-declined", { reason, split, entries: slice.length, ...facts }, input.telemetry?.origin?.id);
			if (observationTracing()) traceObservation("offer-declined", { reason, split, entries: slice.length, ...facts });
			return raw;
		};
		if (!offer) return declined("no-offer");
		if (!offer.isCurrent()) return declined("not-current");
		const proposed = build(offer.text);
		const proposedTokens = priceUserText(proposed);
		const window = input.model.contextWindow;
		// An unknown window refuses nothing: the longer raw text would go out on the same route.
		const fits =
			!(window > 0) ||
			(proposedTokens <= summaryHardInputLimit(window, maxTokens) &&
				proposedTokens + summaryOutputReserveRoom(window, maxTokens, summaryRoom) + 64 <= window);
		if (!fits) return declined("no-fit", { proposed: proposedTokens, window: input.model.contextWindow });
		const use = { originalInputTokens: priceUserText(raw), substitutedInputTokens: proposedTokens };
		if (use.substitutedInputTokens >= use.originalInputTokens)
			return declined("no-gain", { proposed: use.substitutedInputTokens, raw: use.originalInputTokens });
		fold.memoryOffer = offer;
		fold.declineMemoryOffer = (reason) => {
			declined(reason, { proposed: use.substitutedInputTokens, raw: use.originalInputTokens });
		};
		fold.commitMemoryOffer = () => {
			offer.onUse?.(use);
			if (observationTracing())
				traceObservation("offer-chosen", {
					receipt: offer.receipt,
					...use,
					retainedBoundary: firstKept?.turnId ?? null,
				});
		};
		return proposed;
	};
	return { represent, offersFailed };
}
