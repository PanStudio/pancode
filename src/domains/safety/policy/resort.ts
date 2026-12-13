// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { canonicalizePath } from "../../../core/path-canonical.js";
import { selfPancodeBinDir } from "../../../core/tool-env-controls.js";
import { ToolNames } from "../../../core/tool-names.js";
import type { Classification, ClassifierCall } from "../action-classifier.js";
import { cleansIgnoredFiles, SNAPSHOT_RECOVERABLE_GIT_PATTERNS } from "../containment.js";
import { CONFIRMED_POSTURE } from "../contract.js";
import type { DamageControlMatch } from "../damage-control.js";
import type { evaluateBashPolicy } from "../policy-bash-net.js";
import { HIDDEN_CONTENT_RULE_ID } from "../policy-bash-net.js";
import { hidesShellContent } from "../policy-bash-paths.js";
import type { ResortedDamageControl } from "../policy-damage-resort.js";
import {
	containedShellCall,
	DEFAULT_RESORTED_REASON,
	effectiveClassification,
	isHardMatch,
	matchingSourcedRules,
	OPERATOR_ONLY_ASKS,
	snapshotRecoverableRule,
} from "../policy-damage-resort.js";
import type { DeferredAsk, SafetyPolicyDecision, SourcedRule } from "../policy-engine.js";
import { SCRIPT_UNPLACEABLE_RULE_ID } from "../policy-floor-scripts.js";
import { HUB_CONFIRM_RULE_ID } from "../routing-settings.js";
import { SANDBOX_ESCAPE_RULE_ID } from "../sandbox-escape.js";
import { isStandaloneHubStateMutation } from "../skill-mutation-commands.js";
import { type DecisionBase, gateDecision } from "./decisions.js";

/** What {@link OperatorDefaultScope} resolves to for one evaluation. */
export interface DefaultResort {
	/** Canonical: the built-in temp roots plus the operator's valid scratch roots. */
	scratchRoots: ReadonlyArray<string>;
	/** The call runs in the main-session sandbox. */
	contained: boolean;
	/** A workspace snapshot precedes a destructive call. */
	snapshots: boolean;
	/** The contained call runs in the read-only sandbox. */
	readOnly?: true;
	/** The call would run contained but asks to leave the sandbox with `unsandboxed: true`. */
	leavesSandbox?: true;
}

/** Rule id of an unrecognized bash command admitted inside a write-confined worker sandbox (row 371, M-49). */
export const WORKER_SANDBOX_CONTAINED_RULE_ID = "worker-sandbox-contained";

/**
 * Built-in reason codes for script-content asks a session option answers by pinning the script's content.
 * A project command id cannot take them because its reason code is prefixed with `project-policy:`.
 */
const SCRIPT_CONTENT_ASKS: ReadonlySet<string> = new Set([HIDDEN_CONTENT_RULE_ID, SCRIPT_UNPLACEABLE_RULE_ID]);

export function createEngineResort(
	cwd: string,
	workerSandboxContained: boolean,
	sourcedRules: ReadonlyArray<SourcedRule>,
) {
	/**
	 * What the operator's default makes of the damage-control rules a call
	 * matched (Phase 2c). A hit the workspace snapshot taken right before the
	 * call can undo yields; every other former hard block is deferred as an ask
	 * for the safety judge; an authored ask rule no snapshot undoes keeps its
	 * ask rail.
	 */
	const resortDamageControl = (
		scans: ReadonlyArray<string>,
		raw: Classification,
		command: string | null,
		resort: DefaultResort,
	): ResortedDamageControl => {
		const hits = scans.length > 0 ? matchingSourcedRules(scans, sourcedRules) : [];
		const undoes = (entry: { match: DamageControlMatch; pattern: RegExp }): boolean =>
			resort.snapshots &&
			snapshotRecoverableRule(entry.match.ruleId, entry.pattern, scans, command, resort.scratchRoots, cwd);
		const yielded = hits.filter(undoes);
		const hard = hits.filter((entry) => isHardMatch(entry.match) && !undoes(entry));
		const soft = hits.filter((entry) => !isHardMatch(entry.match) && !undoes(entry));
		const patternDestructive = raw.actionClass === "git_destructive";
		const patternUndone =
			patternDestructive &&
			resort.snapshots &&
			raw.reasons.every((reason) => SNAPSHOT_RECOVERABLE_GIT_PATTERNS.has(reason)) &&
			!cleansIgnoredFiles(command ?? "");
		const first = hard[0];
		let ask: DeferredAsk | null = null;
		if (first !== undefined) {
			ask = {
				ruleId: first.match.ruleId,
				reasonCode: `damage-control:${first.match.ruleId}`,
				reasons: [...raw.reasons, ...hard.map((entry) => entry.match.reason), DEFAULT_RESORTED_REASON],
				match: first.match,
				policySource: first.source,
			};
		} else if (patternDestructive && !patternUndone && soft.length === 0) {
			ask = {
				reasonCode: "classification:git_destructive",
				reasons: [...raw.reasons, DEFAULT_RESORTED_REASON],
				policySource: "damage-control:base",
			};
		}
		const askRule = soft[0] === undefined ? null : { match: soft[0].match, source: soft[0].source };
		const ruling = first ?? askRule;
		// A hit the snapshot undoes does not lend the call its class, and a
		// recoverable discard runs as the command it is.
		const classification =
			ruling !== null
				? effectiveClassification(raw, ruling.match)
				: patternUndone
					? { actionClass: "execute" as const, reasons: [...raw.reasons, "snapshot-recoverable"] }
					: raw;
		const recoverable = yielded[0];
		return {
			classification,
			ask,
			askRule,
			recoverable: recoverable !== undefined ? { match: recoverable.match } : patternUndone ? { match: null } : null,
		};
	};

	/**
	 * A command bash passed but did not recognize, run where this worker's OS sandbox confines its writes, takes the verdict
	 * main bash's sandbox gives it at default (row 371 for hidden content, M-49 for any other): it passed every other rail,
	 * so autonomy admits it as contained. A call main bash's sandbox would not hold (`unsandboxed: true`, outward) still
	 * meets the worker's permission routing, as does every call of a worker with no such sandbox.
	 */
	const workerContainedUnrecognized = (
		bash: ReturnType<typeof evaluateBashPolicy>,
		call: ClassifierCall,
		classification: Classification,
		command: string | null,
		posture: string | undefined,
	): ReturnType<typeof evaluateBashPolicy> => {
		if (!workerSandboxContained || command === null || posture === CONFIRMED_POSTURE) return bash;
		if (bash.kind !== "allow" || bash.execRecognition !== "unrecognized") return bash;
		if (call.tool !== ToolNames.Bash || !containedShellCall(call, classification, null)) return bash;
		return {
			...bash,
			ruleId: WORKER_SANDBOX_CONTAINED_RULE_ID,
			reasonCode: WORKER_SANDBOX_CONTAINED_RULE_ID,
			reasons: [
				hidesShellContent(command, posture)
					? "its variables, script or interpreter source hide which paths it touches, and this worker's OS sandbox confines its writes to the worker's own roots, as main bash's sandbox does at default"
					: "it is outside the no-prompt set, and this worker's OS sandbox confines its writes to the worker's own roots, as main bash's sandbox does at default",
				...bash.reasons,
			],
			execRecognition: "recognized",
		};
	};

	/**
	 * Settles a decision of the operator's default (Phase 2c): a hard block
	 * stands; a deferred former block asks unless an operator-only ask already
	 * holds the call; a contained call carries the sandbox it runs in; a call
	 * whose discards or deletes only the snapshot taken before it undoes says
	 * so, and the registry refuses it when that snapshot cannot be taken.
	 * A deferred former block keeps the net's own ask reasons; a deferred
	 * sandbox escape takes the escape-only shape only when the net allowed or
	 * asked on script content, and otherwise joins its reasons to the net's ask.
	 */
	const settleDefault = (
		decision: SafetyPolicyDecision,
		base: DecisionBase,
		deferred: DeferredAsk | null,
		resort: DefaultResort,
		recoverable: boolean,
	): SafetyPolicyDecision => {
		if (decision.kind === "block") return decision;
		let out = decision;
		const operatorOnly = out.kind === "ask" && out.ruleId !== undefined && OPERATOR_ONLY_ASKS.has(out.ruleId);
		// An operator's approval of this exact call already answered the deferred ask.
		if (deferred !== null && base.posture !== CONFIRMED_POSTURE && !operatorOnly) {
			// Keep the net's own ask (with the escape reason) unless a session option answers it via script content;
			// carry the net's ask reasons on deferred former blocks.
			const scriptContentAsk = SCRIPT_CONTENT_ASKS.has(out.reasonCode);
			if (out.kind === "ask" && deferred.ruleId === SANDBOX_ESCAPE_RULE_ID && !scriptContentAsk) {
				out = { ...out, reasons: [...out.reasons, ...deferred.reasons] };
			} else if (out.kind === "ask" && deferred.ruleId !== SANDBOX_ESCAPE_RULE_ID) {
				out = gateDecision("ask", base, { ...deferred, reasons: [...deferred.reasons, ...out.reasons] });
			} else {
				out = gateDecision("ask", base, deferred);
			}
		} else if (deferred !== null) {
			out = { ...out, reasons: [...out.reasons, ...deferred.reasons] };
		}
		// A standalone `pancode hub` or `pancode archive import` mutation writes
		// `.pancode/` and PanCode's state/config dirs, which the sandbox binds
		// read-only; keeping it sandboxed guarantees failure and forces a second card.
		const uncontainedHubMutation =
			resort.readOnly !== true &&
			deferred === null &&
			out.ruleId === HUB_CONFIRM_RULE_ID &&
			base.command !== undefined &&
			selfPancodeBinDir(false) !== null &&
			isStandaloneHubStateMutation(base.command);
		if (resort.contained && !uncontainedHubMutation) {
			out = {
				...out,
				shellSandbox: {
					workspace: canonicalizePath(cwd) ?? cwd,
					scratchRoots: resort.scratchRoots,
					...(resort.readOnly === true ? { readOnly: true as const } : {}),
				},
			};
		}
		if (recoverable && resort.snapshots) out = { ...out, recoverable: true };
		return out;
	};

	return { resortDamageControl, workerContainedUnrecognized, settleDefault };
}
