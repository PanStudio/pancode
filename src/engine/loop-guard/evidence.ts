// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { gitCallIdentity } from "../../core/git-inspect.js";
import { shellCommandOnlyReads } from "../../core/read-only-calls.js";
import { isHarnessExtensionToolName, ToolNames } from "../../core/tool-names.js";
import { dispatchMutatedParentWorkspace } from "../../domains/dispatch/workspace-mutation.js";
import type { MiddlewareEffect, MiddlewareHookInput } from "../../domains/middleware/types.js";
import { hashToolCall } from "../../domains/safety/loop-detector.js";
import { clipFailure, crossArgumentResultMessage } from "../loop-guard-reasons.js";
import { callIdentity, stagnationFingerprint } from "../loop-guard-repeat.js";
import {
	BASH_REPEAT_CREDIT_MS,
	bumpBoundedCounter,
	CROSS_ARGUMENT_RESULT_MIN_BYTES,
	collectBlockedLongEnough,
	getOrCreateBoundedMap,
	NO_TURN_BUCKET,
	RESULT_STAGNATION_THRESHOLD,
	resultCarriesEvidence,
	SUCCEEDED_FINGERPRINT_LIMIT,
	setBoundedEntry,
	setBoundedLruEntry,
} from "./shared.js";

export function createLoopGuardEvidence(onStateChange: () => void) {
	/**
	 * Per-turn count of parent-workspace mutations, including sealed delegated
	 * work. The identical-call key carries it, so a check rerun after a change
	 * is fresh while a verbatim repeat with nothing changed still counts.
	 */
	const mutationEpochByTurn = new Map<string, number>();
	/**
	 * Per turn: successful calls that may have changed state, the workspace
	 * writes above plus bash commands that are not plain reads, typed git add
	 * and commit, and extension calls not declared read-only, and how many each
	 * call identity made. A call's repeat key counts only the others', so a
	 * mutating call repeated verbatim still loops while it resets every other
	 * call's count (F-C13). A fast bash result that repeats its previous
	 * outcome does not re-key other calls, so alternating unchanged commands
	 * cannot keep resetting each other's epoch (#78).
	 */
	const stateChangesByTurn = new Map<string, number>();
	const stateChangesByIdentityByTurn = new Map<string, Map<string, number>>();
	const repeatEpoch = (turnKey: string, identity: string): number =>
		(stateChangesByTurn.get(turnKey) ?? 0) - (stateChangesByIdentityByTurn.get(turnKey)?.get(identity) ?? 0);
	/** Successful collect snapshots only; a lower pending count advances this call's repeat epoch. */
	const monitorCollectProgress = new Map<string, { pendingCount: number; epoch: number }>();
	/**
	 * Per turn and call identity: the repeat epoch a changed result (or, for
	 * bash, a slow run) earned, the last result seen, and whether that result
	 * matched the one before it. A stateful tool such as an extension's
	 * next_step returns a new answer to the same arguments, which is progress,
	 * so only identical results count toward a repeat (#445, F-C13). A monitor or
	 * ledger read also keeps when it last answered ok and its wait epochs (307).
	 */
	const repeatCredit = new Map<
		string,
		{ epoch: number; lastResult: string | null; repeatedResult: boolean; answeredAt: number | null; waited: number }
	>();
	/**
	 * Per-fingerprint count of successful executions this run, for the evidence
	 * anchor: when a looped call already returned a result, the block reason
	 * points the model at that result instead of only asking for a new strategy.
	 * Bounded LRU (larger than the turn maps because a turn can retrieve from
	 * many distinct calls before it starts repeating one).
	 */
	const succeededFingerprints = new Map<string, number>();
	// Last error text per call identity, so a blocked repeat can restate why it failed.
	const failedResults = new Map<string, string>();
	/**
	 * Per-turn streak of consecutive same-shape calls (size args ignored) whose
	 * outputs hashed identically. Only the latest streak per turn is tracked:
	 * stagnation is a consecutive-call property, so any differently shaped or
	 * differently answered call resets it.
	 */
	const stagnationByTurn = new Map<string, { reducedFingerprint: string; resultFingerprint: string; streak: number }>();
	const crossArgumentResultsByTurn = new Map<
		string,
		{ tool: string; resultFingerprint: string; argumentFingerprints: Set<string>; warned: boolean }
	>();

	const monitorCollectKey = (turnKey: string, args: MiddlewareHookInput["toolArgs"]): string =>
		`${turnKey}|${hashToolCall(ToolNames.Monitor, args ?? {})}`;

	const observedCollectPendingCount = (input: MiddlewareHookInput): number | null => {
		if (input.toolName !== ToolNames.Monitor || input.toolArgs?.mode !== "collect" || input.metadata?.resultKind !== "ok")
			return null;
		const details = input.toolResultDetails;
		const runCount = details?.runCount;
		if (details?.mode !== "collect" || typeof runCount !== "number" || !Number.isSafeInteger(runCount) || runCount <= 0)
			return null;
		if (details.complete === true) return Array.isArray(details.runs) && details.runs.length === runCount ? 0 : null;
		const pendingCount = details.pendingCount;
		if (
			details.complete !== false ||
			typeof pendingCount !== "number" ||
			!Number.isSafeInteger(pendingCount) ||
			pendingCount <= 0 ||
			pendingCount > runCount ||
			!Array.isArray(details.pendingRunIds) ||
			details.pendingRunIds.length !== pendingCount ||
			!details.pendingRunIds.every((runId) => typeof runId === "string" && runId.length > 0)
		)
			return null;
		return pendingCount;
	};

	const repeatCreditKey = (turnKey: string, tool: string, args: Readonly<Record<string, unknown>> | undefined): string =>
		`${turnKey}\0${callIdentity(tool, args as Record<string, unknown> | undefined)}`;

	/**
	 * Grant the next repeat of this call a new epoch when its result changed, or
	 * when a bash call ran long; reports both `ranLong` (for stagnation clearing
	 * and slow-poll re-keying) and `repeatedResult` (so unchanged fast bash
	 * calls do not re-key other calls, #78).
	 */
	const recordRepeatCredit = (
		input: MiddlewareHookInput,
		now: number,
	): { ranLong: boolean; repeatedResult: boolean } => {
		const tool = input.toolName;
		if (typeof tool !== "string" || tool.length === 0) return { ranLong: false, repeatedResult: false };
		const key = repeatCreditKey(input.turnId ?? NO_TURN_BUCKET, tool, input.toolArgs);
		const previous = repeatCredit.get(key);
		const elapsedMs = input.toolResultDetails?.elapsedMs;
		const ranLong = tool === ToolNames.Bash && typeof elapsedMs === "number" && elapsedMs >= BASH_REPEAT_CREDIT_MS;
		const outcome = input.metadata?.outcomeFingerprint;
		const lastResult = typeof outcome === "string" ? outcome : null;
		const changed =
			previous !== undefined && previous.lastResult !== null && lastResult !== null && previous.lastResult !== lastResult;
		// Runs and peers change what a monitor or ledger read answers, so it never claims a repeated result (307).
		const shared = tool === ToolNames.Monitor || (tool === ToolNames.Ledger && input.toolArgs?.action === "read");
		const repeatedResult = !shared && previous !== undefined && lastResult !== null && previous.lastResult === lastResult;
		setBoundedEntry(
			repeatCredit,
			key,
			{
				epoch: (previous?.epoch ?? 0) + (ranLong || changed ? 1 : 0),
				lastResult,
				repeatedResult,
				answeredAt: shared && input.metadata?.resultKind === "ok" ? now : null,
				waited: previous?.waited ?? 0,
			},
			SUCCEEDED_FINGERPRINT_LIMIT,
		);
		return { ranLong, repeatedResult };
	};

	/**
	 * The call's repeat credit. A monitor or ledger read that comes
	 * BASH_REPEAT_CREDIT_MS or more after the identical read last answered ok
	 * first earns a wait epoch and clears the stagnation streak, as a slow bash
	 * poll does; the grant consumes the gap, so a rejudge earns no second one.
	 */
	const takeRepeatCredit = (turnKey: string, tool: string, args: MiddlewareHookInput["toolArgs"], now: number) => {
		const credit = repeatCredit.get(repeatCreditKey(turnKey, tool, args));
		if (credit !== undefined && credit.answeredAt !== null && now - credit.answeredAt >= BASH_REPEAT_CREDIT_MS) {
			credit.waited += 1;
			credit.answeredAt = now;
			stagnationByTurn.delete(turnKey);
		}
		return credit;
	};

	const recordMonitorCollectProgress = (input: MiddlewareHookInput): void => {
		const pendingCount = observedCollectPendingCount(input);
		if (pendingCount === null) return;
		const key = monitorCollectKey(input.turnId ?? NO_TURN_BUCKET, input.toolArgs);
		const previous = monitorCollectProgress.get(key);
		// Ignore unchanged or older snapshots. Only a strict decrease can grant
		// another repeat epoch, so one batch permits at most runCount advances.
		// A collect that genuinely blocked for a while also advances: each such
		// poll spends real time rather than tokens, and without it a coordinator
		// waiting on one slow worker loses its tools on the third poll (D3).
		if (previous !== undefined && pendingCount >= previous.pendingCount && !collectBlockedLongEnough(input)) return;
		setBoundedEntry(
			monitorCollectProgress,
			key,
			{ pendingCount, epoch: previous === undefined ? 0 : previous.epoch + 1 },
			SUCCEEDED_FINGERPRINT_LIMIT,
		);
	};

	// after_tool touchpoint: the parent workspace changed. A failed dispatch can
	// still carry a verified receipt for work already applied to that workspace.
	// Also records the wider state changes the repeat key counts (F-C13).
	const recordWorkspaceMutation = (
		input: MiddlewareHookInput,
		repeat: { ranLong: boolean; repeatedResult: boolean },
	): boolean => {
		const ok = input.metadata?.resultKind === "ok";
		const directWrite = ok && (input.toolName === ToolNames.Write || input.toolName === ToolNames.Edit);
		const delegatedWrite =
			input.toolName === ToolNames.Dispatch && dispatchMutatedParentWorkspace(input.toolResultDetails);
		// A desk read, a desk record write, a desk read: the third read answers
		// from the new record, so it is not a repeat of the first two (F-C13).
		// Any extension tool that did not declare itself read-only may have
		// written, and so may any bash command that is not a plain read, and a
		// typed git add or commit, direct or through the gateway (Astra r2-4).
		// These re-key repeats and forget read coverage; the workspace epoch the
		// registry's denial memory keys on still moves for file writes alone.
		const bashStateChange = ok && input.toolName === ToolNames.Bash && !shellCommandOnlyReads(input.toolArgs?.command);
		const stateChange =
			bashStateChange ||
			(ok &&
				input.toolName !== undefined &&
				((input.toolName === ToolNames.Git && gitCallIdentity(input.toolArgs ?? {}) === null) ||
					(isHarnessExtensionToolName(input.toolName) && input.metadata?.toolReadOnly !== true)));
		// A write that republished identical bytes changed nothing. Counting it
		// as a mutation re-keys every later repeat, so a worker that rewrites a
		// committed file and re-runs `git commit` between each attempt never
		// reaches a third identical call and burns the whole tool-call cap.
		const workspaceWrite = delegatedWrite || (directWrite && input.toolResultDetails?.unchanged !== true);
		if (!workspaceWrite && !stateChange) return false;
		const turnKey = input.turnId ?? NO_TURN_BUCKET;
		// Alternating fast bash commands whose outputs never change would each
		// bump the other's repeatEpoch and evade repeat detection forever (#78).
		// Read coverage still clears below because identical output does not
		// prove untouched files.
		if (!(bashStateChange && repeat.repeatedResult && !repeat.ranLong)) {
			bumpBoundedCounter(stateChangesByTurn, turnKey);
			if (input.toolName !== undefined) {
				const byIdentity = getOrCreateBoundedMap(stateChangesByIdentityByTurn, turnKey);
				// Evicting an identity only raises its epoch, which admits more, never less.
				bumpBoundedCounter(byIdentity, callIdentity(input.toolName, input.toolArgs), SUCCEEDED_FINGERPRINT_LIMIT);
			}
		}
		// Coverage keys on size and mtime, which a state change can keep
		// (an equal-length sed -i in one mtime tick, cp -p, git checkout), and
		// the guard cannot tell which paths a command touched, so forget it all.
		onStateChange();
		if (!workspaceWrite) return false;
		bumpBoundedCounter(mutationEpochByTurn, turnKey);
		return true;
	};

	// A successful call records a success for its canonical fingerprint.
	// Blocked calls never reach here, so only real results anchor.
	const recordSuccessfulResult = (input: MiddlewareHookInput): void => {
		const identityTool = input.toolName;
		if (typeof identityTool === "string" && identityTool.length > 0) {
			const identity = callIdentity(identityTool, input.toolArgs);
			const failure =
				input.metadata?.resultKind !== "ok" && typeof input.metadata?.errorMessage === "string"
					? clipFailure(input.metadata.errorMessage)
					: undefined;
			if (failure !== undefined) setBoundedLruEntry(failedResults, identity, failure, SUCCEEDED_FINGERPRINT_LIMIT);
			else failedResults.delete(identity);
		}
		if (input.metadata?.resultKind !== "ok") return;
		if (!resultCarriesEvidence(input.toolResultDetails)) return;
		const tool = input.toolName;
		if (typeof tool !== "string" || tool.length === 0) return;
		bumpBoundedCounter(succeededFingerprints, callIdentity(tool, input.toolArgs), SUCCEEDED_FINGERPRINT_LIMIT);
	};

	/** A call refused for its arguments never reaches after_tool; its fault is what a block restates. */
	const recordRefusal = (identity: string, argumentFault: string): string => {
		const failure = clipFailure(argumentFault) ?? argumentFault;
		setBoundedLruEntry(failedResults, identity, failure, SUCCEEDED_FINGERPRINT_LIMIT);
		return failure;
	};

	// after_tool touchpoint: extend or reset the per-turn stagnation streak. A
	// result without a fingerprint (errors, non-string outputs) breaks the
	// streak rather than extending it.
	const recordResultForStagnation = (input: MiddlewareHookInput): void => {
		const turnKey = input.turnId ?? NO_TURN_BUCKET;
		const tool = input.toolName;
		const resultFingerprint = input.metadata?.resultFingerprint;
		if (
			typeof tool !== "string" ||
			tool.length === 0 ||
			input.metadata?.resultKind !== "ok" ||
			typeof resultFingerprint !== "string"
		) {
			stagnationByTurn.delete(turnKey);
			return;
		}
		// A pending collect that blocked is waiting on workers, not re-reading an
		// unchanged answer, so it never extends a stagnation streak (D3).
		if (collectBlockedLongEnough(input)) {
			stagnationByTurn.delete(turnKey);
			return;
		}
		const reducedFingerprint = stagnationFingerprint(tool, input.toolArgs);
		const previous = stagnationByTurn.get(turnKey);
		if (
			previous !== undefined &&
			previous.reducedFingerprint === reducedFingerprint &&
			previous.resultFingerprint === resultFingerprint
		) {
			previous.streak += 1;
			return;
		}
		setBoundedEntry(stagnationByTurn, turnKey, { reducedFingerprint, resultFingerprint, streak: 1 });
	};

	// Diagnostic-only coverage for tools that accept a substantive argument but
	// ignore it. Track one consecutive same-tool/result streak per turn and
	// annotate the third distinct argument shape. Short generic outputs and
	// zero-item cap stubs are deliberately excluded, and so are empty searches
	// (shownCount 0): a zero-match notice never echoes the pattern, so every
	// pattern returns the same text (288). This path never blocks.
	const crossArgumentResultEffects = (input: MiddlewareHookInput): ReadonlyArray<MiddlewareEffect> => {
		const turnKey = input.turnId ?? NO_TURN_BUCKET;
		const tool = input.toolName;
		const resultFingerprint = input.metadata?.resultFingerprint;
		const resultBytes = input.metadata?.resultBytes;
		const observation = input.toolResultDetails?.observation as { shownCount?: unknown } | null | undefined;
		if (
			typeof tool !== "string" ||
			tool.length === 0 ||
			input.metadata?.actionClass !== "read" ||
			input.metadata?.resultKind !== "ok" ||
			typeof resultFingerprint !== "string" ||
			typeof resultBytes !== "number" ||
			resultBytes < CROSS_ARGUMENT_RESULT_MIN_BYTES ||
			!resultCarriesEvidence(input.toolResultDetails) ||
			observation?.shownCount === 0
		) {
			crossArgumentResultsByTurn.delete(turnKey);
			return [];
		}
		const argumentFingerprint = stagnationFingerprint(tool, input.toolArgs);
		const previous = crossArgumentResultsByTurn.get(turnKey);
		if (previous?.tool === tool && previous.resultFingerprint === resultFingerprint) {
			if (previous.warned) return [];
			previous.argumentFingerprints.add(argumentFingerprint);
			if (previous.argumentFingerprints.size >= RESULT_STAGNATION_THRESHOLD) {
				previous.warned = true;
				return [
					{
						kind: "annotate_tool_result",
						message: crossArgumentResultMessage(tool, previous.argumentFingerprints.size),
						severity: "warn",
					},
				];
			}
			return [];
		}
		setBoundedEntry(crossArgumentResultsByTurn, turnKey, {
			tool,
			resultFingerprint,
			argumentFingerprints: new Set([argumentFingerprint]),
			warned: false,
		});
		return [];
	};

	return {
		mutationEpoch: (turnId: string) => mutationEpochByTurn.get(turnId) ?? 0,
		repeatEpoch,
		collectEpoch: (turnKey: string, args: MiddlewareHookInput["toolArgs"]) =>
			monitorCollectProgress.get(monitorCollectKey(turnKey, args))?.epoch ?? 0,
		takeRepeatCredit,
		priorSuccessCount: (fingerprint: string) => succeededFingerprints.get(fingerprint) ?? 0,
		priorFailure: (identity: string) => failedResults.get(identity),
		stagnationEntry: (turnKey: string) => stagnationByTurn.get(turnKey),
		clearStagnation: (turnKey: string) => {
			stagnationByTurn.delete(turnKey);
		},
		recordWorkspaceMutation,
		recordMonitorCollectProgress,
		recordRefusal,
		recordSuccessfulResult,
		recordResultForStagnation,
		recordRepeatCredit,
		crossArgumentResultEffects,
	};
}
