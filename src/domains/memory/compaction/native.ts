// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { prepareProviderCheckpoint } from "../../../core/provider-checkpoint.js";
import { ProviderCompactionError } from "../../../core/provider-checkpoint-handle.js";
import { foldWorkingSet, recallableRefs } from "../../context/index.js";
import {
	calculateContextTokens,
	formatExactFacts,
	getLastAssistantUsage,
	latestSkillContextState,
} from "../../session/index.js";
import { openCallScope } from "../../telemetry/index.js";
import {
	conversationMessages,
	extractFileOps,
	extractOperatorNotes,
	formatOperatorNotes,
	nativeSkipReason,
	operatorMessageText,
} from "./ledger-extract.js";
import { captureSkillContext } from "./skill-context.js";
import { addCompactionUsage } from "./summary-stream.js";
import type { CompactInput, CompactionCallObservation, CompactResult, FoldScope } from "./types.js";

/** The provider-native checkpoint attempt: its result, or undefined with the fallback reason left on `fold`. */
export async function compactNatively(
	input: CompactInput,
	providerCompaction: NonNullable<CompactInput["providerCompaction"]>,
	providerCheckpointSource: NonNullable<CompactInput["providerCheckpointSource"]>,
	fold: FoldScope,
): Promise<CompactResult | undefined> {
	const skip = nativeSkipReason(input);
	if (skip !== undefined)
		return {
			summary: "",
			firstKeptEntryIndex: input.entries.length,
			firstKeptTurnId: null,
			tokensBefore: calculateContextTokens(input.entries, getLastAssistantUsage(input.entries), input.continuityNote),
			messagesSummarized: 0,
			conversationMessagesSummarized: 0,
			isSplitTurn: false,
			emptyReason: skip,
			...(skip === "below-summary-room" ? { noGain: true } : {}),
		};
	input.signal?.throwIfAborted();
	const selection =
		input.skillContextState === null ? undefined : (input.skillContextState ?? latestSkillContextState(input.entries));
	const skillContext = captureSkillContext(input.entries, selection);
	const scope = await openCallScope(
		input.telemetry && { ...input.telemetry, purpose: "compaction.native" },
		input.model,
	);
	const observations: CompactionCallObservation[] = [];
	scope.startAttempt({ roundKind: "normal", toolChoice: "auto" });
	try {
		if (!skillContext && input.entries.some((entry) => entry.kind === "skillActivation" && !entry.activation.runId))
			throw new ProviderCompactionError("native-skills-unverified");
		await scope.admit((hold) => input.beforeSummaryCall?.(hold, input.signal));
		input.signal?.throwIfAborted();
		const native = await scope.withContext(() => providerCompaction((call) => observations.push(call), scope));
		scope.settle({ stopReason: "stop", usage: native.usage });
		fold.nativeUsage = addCompactionUsage(undefined, native.usage);
		input.signal?.throwIfAborted();
		const cutCursor = [...input.entries].reverse().find((entry) => entry.kind === "message")?.turnId ?? "";
		const prepared = prepareProviderCheckpoint(
			{
				...native,
				...providerCheckpointSource,
				version: 1,
				createdAt: new Date().toISOString(),
				cutCursor,
				entryRefs: input.entries.map((entry) => entry.turnId),
				receiptRefs: input.entries
					.filter((entry) => entry.kind === "workerRun" || entry.kind === "skillActivation")
					.map((entry) => entry.turnId),
				recallRefs: input.entries
					.filter((entry) => entry.kind === "message" && entry.role === "tool_result")
					.map((entry) => entry.turnId),
				skillContext: skillContext ?? null,
			},
			input.signal,
		);
		const latestUser = [...input.entries]
			.reverse()
			.find(
				(entry) =>
					entry.kind === "message" &&
					entry.role === "user" &&
					(entry.payload as { synthetic?: unknown } | null)?.synthetic !== true,
			);
		const text = latestUser?.kind === "message" ? operatorMessageText(latestUser) : null;
		const userContext =
			!input.pendingOperatorTurn && latestUser && text ? { turnId: latestUser.turnId, text } : undefined;
		return {
			providerCheckpoint: prepared.handle,
			publishProviderCheckpoint: prepared.publish,
			checkpointParentTurnId: cutCursor,
			summary: `Native Codex checkpoint; original history is retained for recall.${formatOperatorNotes(extractOperatorNotes(input.entries, input.instructions))}${formatExactFacts(extractFileOps(input.entries), input.entries, input.cwd, recallableRefs(input.entries, foldWorkingSet(input.entries), { keptFrom: input.entries.length }))}`,
			firstKeptEntryIndex: input.entries.length,
			firstKeptTurnId: null,
			tokensBefore: calculateContextTokens(input.entries, getLastAssistantUsage(input.entries), input.continuityNote),
			messagesSummarized: input.entries.filter((entry) => entry.kind === "message").length,
			conversationMessagesSummarized: conversationMessages(input.entries),
			isSplitTurn: false,
			...(fold.nativeUsage ? { usage: fold.nativeUsage } : {}),
			...(skillContext ? { skillContext } : {}),
			...(userContext ? { userContext } : {}),
		};
	} catch (error) {
		scope.settle({ stopReason: input.signal?.aborted ? "aborted" : "error", callInvoked: false });
		input.signal?.throwIfAborted();
		if (!(error instanceof ProviderCompactionError)) throw error;
		fold.fallbackReason = error.category;
	} finally {
		for (const call of observations) input.onCall?.({ ...call, ...scope.identity() });
		await scope.close();
	}
	return undefined;
}
