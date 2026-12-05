// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { effectiveToolCall } from "../../../core/tool-surface.js";
import { asRecord as payloadObject } from "../../../core/type-guards.js";
import {
	hostSkillReceiptDigest,
	latestSkillContextState,
	type SessionEntry,
	type SkillContextCheckpoint,
	type SkillContextState,
	skillContextContentHash,
	verifiedSkillContextCheckpoint,
} from "../../session/index.js";
import { contentBlocks, findLatestCompactionIndex } from "./ledger-extract.js";

const isUserMessage = (entry: SessionEntry | undefined): boolean => entry?.kind === "message" && entry.role === "user";

/**
 * A dispatch fold appends a worker's skill loads to this ledger tagged with
 * its run (`foldDispatchSkillActivations`). The worker read those instructions
 * in its own subprocess and nothing in this transcript carries them, yet
 * protecting the receipt's turn froze every later cut (#422). Skip a receipt
 * only when that is provable: it names no main user turn and no main call in
 * its turn loads the same skill. Anything ambiguous keeps protection.
 */
function isFoldedWorkerRunResult(entries: ReadonlyArray<SessionEntry>, index: number): boolean {
	const entry = entries[index];
	if (entry?.kind !== "skillActivation" || entry.activation.runId === undefined) return false;
	const { name, turnId } = entry.activation;
	if (turnId && entries.some((candidate) => candidate.turnId === turnId && isUserMessage(candidate))) return false;
	let start = index;
	while (start > 0 && !isUserMessage(entries[start])) start--;
	let end = index + 1;
	while (end < entries.length && !isUserMessage(entries[end])) end++;
	return !entries
		.slice(start, end)
		.some(
			(candidate) =>
				candidate.kind === "message" &&
				candidate.role === "tool_call" &&
				historicalSkillCall(payloadObject(candidate.payload), name) !== null,
		);
}

function findLatestSkillActivationProtectionStart(
	entries: ReadonlyArray<SessionEntry>,
	startIndex: number,
): number | null {
	for (let i = entries.length - 1; i >= startIndex; i--) {
		if (entries[i]?.kind !== "skillActivation" || isFoldedWorkerRunResult(entries, i)) continue;
		const turnStart = findTurnStartForProtection(entries, i, startIndex);
		return turnStart === -1 ? i : turnStart;
	}
	return null;
}

function findTurnStartForProtection(
	entries: ReadonlyArray<SessionEntry>,
	entryIndex: number,
	startIndex: number,
): number {
	for (let i = entryIndex; i >= startIndex; i--) {
		const entry = entries[i];
		if (!entry) continue;
		if (entry.kind === "branchSummary") return i;
		if (entry.kind === "bashExecution") return i;
		if (entry.kind === "message" && entry.role === "user") return i;
	}
	return -1;
}

/**
 * The ledger chains entries linearly, so a result's parent is its own call only
 * when that call was alone in its batch. In a parallel batch the parent chain
 * runs back through sibling calls, results and activation receipts. The load is
 * still verifiable when that chain reaches the call without crossing another
 * assistant or user message, which would make it a different exchange.
 */
function resultFollowsCallInBatch(
	turn: ReadonlyArray<SessionEntry>,
	resultEntry: SessionEntry,
	call: SessionEntry,
): boolean {
	let parent = resultEntry.parentTurnId;
	for (let hops = 0; hops < turn.length && parent; hops++) {
		if (parent === call.turnId) return true;
		const link = turn.find((candidate) => candidate.turnId === parent);
		if (!link) return false;
		if (link.kind === "message" && link.role !== "tool_call" && link.role !== "tool_result") return false;
		parent = link.parentTurnId;
	}
	return false;
}

/**
 * The same linear chaining parents a call on its assistant only when it is the
 * first call of its batch; a later call in a sequential batch is parented on
 * the previous sibling's result (#422). Walk back through sibling calls and
 * results to the issuing assistant. Any other entry on the way, or a chain
 * that leaves the turn, proves nothing.
 */
function batchAssistantForCall(turn: ReadonlyArray<SessionEntry>, call: SessionEntry): SessionEntry | undefined {
	let parent = call.parentTurnId;
	for (let hops = 0; hops < turn.length && parent; hops++) {
		const link = turn.find((candidate) => candidate.turnId === parent);
		if (link?.kind !== "message") return undefined;
		if (link.role === "assistant") return link;
		if (link.role !== "tool_call" && link.role !== "tool_result") return undefined;
		parent = link.parentTurnId;
	}
	return undefined;
}

interface HistoricalSkillCall {
	args: Record<string, unknown>;
	stepId?: string;
}

function historicalSkillCall(payload: Record<string, unknown> | null, name: string): HistoricalSkillCall | null {
	if (!payload || typeof payload.name !== "string") return null;
	const effective = effectiveToolCall(payload.name, payload.args);
	if (effective.toolName === "context" && effective.args?.scope === "skills" && effective.args.name === name)
		return { args: effective.args };
	const args = payloadObject(payload.args);
	if (payload.name !== "gateway" || args?.op !== "chain" || !Array.isArray(args.steps)) return null;
	const steps = args.steps
		.map(payloadObject)
		.filter(
			(step) =>
				step?.capability === "context" &&
				payloadObject(step.args)?.scope === "skills" &&
				payloadObject(step.args)?.name === name,
		);
	const step = steps[0];
	const stepArgs = payloadObject(step?.args);
	return steps.length === 1 && typeof step?.id === "string" && stepArgs ? { args: stepArgs, stepId: step.id } : null;
}

/**
 * Prove the child instructions were actually visible in the complete
 * aggregate: the step settled untruncated (`details.steps`), the child receipt
 * pairs with the call, and the aggregate text carries that receipt verbatim.
 */
function historicalSkillReceipt(
	call: HistoricalSkillCall,
	result: Record<string, unknown> | null,
	summary: Record<string, unknown> | null,
): { result: Record<string, unknown> | null; summary: Record<string, unknown> | null } | null {
	if (call.stepId === undefined) return { result, summary };
	const details = payloadObject(result?.details);
	if (
		details?.op !== "chain" ||
		details.capability !== "context" ||
		summary?.truncated !== false ||
		!Array.isArray(details.chainResults) ||
		!Array.isArray(details.steps) ||
		!Array.isArray(result?.content)
	)
		return null;
	const children = details.chainResults.map(payloadObject).filter((child) => child?.id === call.stepId);
	const child = children[0];
	const receipt = payloadObject(child?.result);
	if (
		children.length !== 1 ||
		child?.capability !== "context" ||
		child.isError !== false ||
		JSON.stringify(child.args) !== JSON.stringify(call.args) ||
		!Array.isArray(receipt?.content)
	)
		return null;
	const rows = details.steps.map(payloadObject).filter((row) => row?.id === call.stepId);
	const row = rows[0];
	if (rows.length !== 1 || row?.capability !== "context" || row.kind !== "ok" || row.truncated !== false) return null;
	const text = (content: unknown[]) => content.map((block) => payloadObject(block)?.text).join("\n");
	const aggregate = text(result.content);
	const body = text(receipt.content);
	// The model read the body only if it sits whole under its own step header
	// and runs to the next section or the end. The header spelling mirrors
	// `chainStepHeader` in src/tools/gateway/chain.ts; the chained-skill
	// contract in tests/extended/chain-output-eviction.test.ts fails if they drift.
	const section = `### step ${call.stepId} (context): ok\n${body}`;
	const at = aggregate.indexOf(section);
	const end = at + section.length;
	if (
		at < 0 ||
		(at > 0 && !aggregate.startsWith("\n\n", at - 2)) ||
		(end !== aggregate.length && !aggregate.startsWith("\n\n", end))
	)
		return null;
	return { result: receipt, summary: { bytes: Buffer.byteLength(body, "utf8"), truncated: false } };
}

/** Recover only complete, uniquely paired historical main-agent loads. Never consult current disk. */
export function captureSkillContext(
	entries: ReadonlyArray<SessionEntry>,
	selection: SkillContextState | undefined,
): SkillContextCheckpoint | undefined {
	if (!selection || selection.unknown) return undefined;
	const newestSelected = Math.max(
		-1,
		...selection.activationRefs.map((ref) => entries.findIndex((entry) => entry.turnId === ref)),
	);
	if (
		selection.activationRefs.length > 0 &&
		entries
			.slice(newestSelected + 1)
			.some((entry) => entry.kind === "skillActivation" && entry.activation.runId === undefined)
	)
		return undefined;
	const skills: SkillContextCheckpoint["skills"] = [];
	for (const ref of selection.activationRefs) {
		const matches = entries.filter((entry) => entry.turnId === ref);
		const entry = matches[0];
		if (matches.length !== 1 || entry?.kind !== "skillActivation") return undefined;
		const activation = entry.activation;
		if (
			activation.runId !== undefined ||
			(activation.triggeredBy !== "tool" && activation.triggeredBy !== "host") ||
			!activation.turnId ||
			activation.drift === "mismatch"
		)
			return undefined;
		// A later load with the same name supersedes this receipt, even if the later evidence is incomplete.
		if (
			entries
				.slice(entries.indexOf(entry) + 1)
				.some(
					(later) =>
						later.kind === "skillActivation" &&
						later.activation.runId === undefined &&
						later.activation.name === activation.name,
				)
		)
			return undefined;
		const request = entries.find((candidate) => candidate.turnId === activation.turnId);
		if (request?.kind !== "message" || request.role !== "user") return undefined;
		const start = entries.indexOf(request);
		const next = entries.findIndex(
			(candidate, index) => index > start && candidate.kind === "message" && candidate.role === "user",
		);
		const turn = entries.slice(start, next < 0 ? undefined : next);
		if (!turn.includes(entry)) return undefined;
		if (activation.triggeredBy === "host") {
			const receipt = entry.hostReceipt;
			if (
				!receipt ||
				entry.parentTurnId !== request.turnId ||
				entries.filter((row) => row.turnId === request.turnId).length !== 1 ||
				typeof receipt.digest !== "string" ||
				hostSkillReceiptDigest(request, activation, receipt.body) !== receipt.digest
			)
				return undefined;
			const content = [{ type: "text" as const, text: receipt.body }];
			skills.push({
				activationRef: ref,
				requestRef: request.turnId,
				hostReceiptRef: ref,
				activation: structuredClone(activation),
				content,
				contentHash: skillContextContentHash(content),
			});
			continue;
		}
		const calls = turn.filter((candidate) => {
			if (candidate.kind !== "message" || candidate.role !== "tool_call") return false;
			const payload = payloadObject(candidate.payload);
			return historicalSkillCall(payload, activation.name) !== null;
		});
		if (calls.length !== 1) return undefined;
		const call = calls[0];
		if (call?.kind !== "message") return undefined;
		const selectedCall = historicalSkillCall(payloadObject(call.payload), activation.name);
		if (!selectedCall) return undefined;
		const callId = payloadObject(call.payload)?.toolCallId;
		if (typeof callId !== "string" || !callId) return undefined;
		const assistant = batchAssistantForCall(turn, call);
		if (
			assistant?.kind !== "message" ||
			assistant.role !== "assistant" ||
			!contentBlocks(assistant.payload).some(
				(block) =>
					block.type === "toolCall" &&
					block.id === callId &&
					block.name === payloadObject(call.payload)?.name &&
					JSON.stringify(block.arguments) === JSON.stringify(payloadObject(call.payload)?.args),
			)
		)
			return undefined;
		const results = entries.filter(
			(candidate) =>
				candidate.kind === "message" &&
				candidate.role === "tool_result" &&
				payloadObject(candidate.payload)?.toolCallId === callId,
		);
		const resultEntry = results[0];
		if (
			results.length !== 1 ||
			resultEntry?.kind !== "message" ||
			!turn.includes(resultEntry) ||
			!resultFollowsCallInBatch(turn, resultEntry, call) ||
			entry.parentTurnId !== request.turnId
		)
			return undefined;
		const payload = payloadObject(resultEntry.payload);
		const selectedReceipt = historicalSkillReceipt(
			selectedCall,
			payloadObject(payload?.result),
			payloadObject(payload?.resultSummary),
		);
		if (!selectedReceipt) return undefined;
		const result = selectedReceipt.result;
		const details = payloadObject(result?.details);
		const observation = payloadObject(details?.observation);
		const resultSummary = selectedReceipt.summary;
		const summaryObservation = payloadObject(resultSummary?.observation);
		const sourceInfo = payloadObject(details?.sourceInfo);
		if (
			payload === null ||
			payload.toolName !== payloadObject(call.payload)?.name ||
			payload.isError !== false ||
			payload.outcome !== "ok" ||
			details?.kind !== "ok" ||
			observation?.truncated !== false ||
			details.workingSet !== undefined ||
			resultSummary?.truncated !== false ||
			summaryObservation?.truncated === true ||
			details.name !== activation.name ||
			details.path !== activation.filePath ||
			details.hash !== activation.hash ||
			details.source !== activation.source ||
			details.sourceOrigin !== activation.sourceOrigin ||
			sourceInfo?.path !== activation.filePath ||
			sourceInfo.scope !== details.scope ||
			sourceInfo.source !== activation.sourceOrigin ||
			(details.drift !== undefined && details.drift !== "match") ||
			details.drift !== activation.drift ||
			!Array.isArray(result?.content) ||
			!result.content.every((block: unknown) => {
				const obj = payloadObject(block);
				return obj?.type === "text" && typeof obj.text === "string";
			})
		)
			return undefined;
		const content = result.content as Array<{ type: "text"; text: string }>;
		const text = content.map((block) => block.text).join("\n");
		if (
			observation.shownBytes !== Buffer.byteLength(text, "utf8") ||
			observation.totalBytes !== observation.shownBytes ||
			resultSummary?.bytes !== observation.shownBytes
		)
			return undefined;
		const requestPayload = payloadObject(request.payload);
		const operatorText = requestPayload?.operatorText;
		const requestText =
			typeof operatorText === "string" && operatorText.trim().length > 0 ? operatorText : requestPayload?.text;
		if (typeof requestText !== "string") return undefined;
		skills.push({
			activationRef: ref,
			requestRef: request.turnId,
			callRef: call.turnId,
			resultRef: resultEntry.turnId,
			activation: structuredClone(activation),
			requestText,
			content: structuredClone(content),
			contentHash: skillContextContentHash(content),
		});
	}
	const checkpoint = { version: 1 as const, skills };
	return verifiedSkillContextCheckpoint(checkpoint) ? checkpoint : undefined;
}

/**
 * The skill context a checkpoint written now carries, held to the one the
 * latest checkpoint in `entries` already carries, and the index the cut must
 * not pass to keep a skill load it cannot carry (null when nothing needs
 * keeping). `entries` is the working-set projection of `rawEntries`, which
 * holds the load receipts. Throws when a carried skill no longer verifies, so
 * a destructive pass never drops one.
 */
export function checkpointSkillContext(
	entries: ReadonlyArray<SessionEntry>,
	rawEntries: ReadonlyArray<SessionEntry>,
	state: SkillContextState | null | undefined,
): { skillContext: SkillContextCheckpoint | undefined; protectedStart: number | null } {
	const prevCompactionIndex = findLatestCompactionIndex(entries);
	const boundaryStart = prevCompactionIndex + 1;
	const selection = state === null ? undefined : (state ?? latestSkillContextState(rawEntries));
	let skillContext = captureSkillContext(rawEntries, selection);
	const priorCheckpoint = entries[prevCompactionIndex];
	// An explicit-off checkpoint carries an empty skill list: nothing was
	// retained, so nothing needs re-verification and later unknown state must
	// not block compaction forever.
	const priorSkillContext =
		priorCheckpoint?.kind === "compactionSummary" &&
		priorCheckpoint.skillContext !== undefined &&
		priorCheckpoint.skillContext.skills.length > 0
			? priorCheckpoint.skillContext
			: undefined;
	// A typed checkpoint is not regenerated from summary prose. Failure to verify
	// its original receipts prevents another destructive pass.
	if (priorSkillContext !== undefined && !skillContext) {
		throw new Error("cannot verify preserved skill context; retaining the existing checkpoint");
	}
	if (priorSkillContext !== undefined) {
		if (!verifiedSkillContextCheckpoint(priorSkillContext)) throw new Error("invalid preserved skill checkpoint");
		for (const previous of priorSkillContext.skills) {
			const current = skillContext?.skills.find((skill) => skill.activationRef === previous.activationRef);
			if (current && JSON.stringify(current) !== JSON.stringify(previous)) {
				throw new Error("preserved skill context no longer matches its captured receipt");
			}
		}
	}
	if (skillContext && priorSkillContext !== undefined) {
		skillContext = {
			version: 1,
			skills: skillContext.skills.map((skill) =>
				structuredClone(
					priorSkillContext.skills.find((previous) => previous.activationRef === skill.activationRef) ?? skill,
				),
			),
		};
	}
	// A checkpoint without the typed field never adjudicated prior activations,
	// so the fallback clamp stays fail-closed across its boundary. A typed
	// checkpoint already retained or explicitly dropped everything before it.
	const untypedPriorCheckpoint =
		priorCheckpoint?.kind === "compactionSummary" && priorCheckpoint.skillContext === undefined;
	const protectedStart = skillContext
		? null
		: findLatestSkillActivationProtectionStart(entries, untypedPriorCheckpoint ? 0 : boundaryStart);
	return { skillContext, protectedStart };
}
