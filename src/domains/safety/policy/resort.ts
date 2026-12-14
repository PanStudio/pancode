// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { canonicalizePath, canonicalizeRawPath } from "../../../core/path-canonical.js";
import { sandboxAvailability } from "../../../core/sandbox/availability.js";
import { selfPancodeBinDir } from "../../../core/tool-env-controls.js";
import { ToolNames } from "../../../core/tool-names.js";
import { type Classification, type ClassifierCall, SCRATCH_SPECIAL } from "../action-classifier.js";
import { readCommand } from "../command-reading.js";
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
import { parseShellScript, type ShellWord, staticCommandName, staticWordValue } from "../shell-syntax.js";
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

/** A substitution runs code even inside a quoted word. Only a single path helper can supply a fixture name (#77). */
function pathHelper(script: string, privateTmp: boolean): boolean {
	const parsed = parseShellScript(script);
	const item = parsed?.items.length === 1 ? parsed.items[0] : undefined;
	const pipe = item?.andOr.pipelines.length === 1 && !item.background ? item.andOr.pipelines[0] : undefined;
	const step = pipe?.commands.length === 1 && !pipe.negated ? pipe.commands[0] : undefined;
	if (!step || step.assignments.length || step.redirects.length) return false;
	const name = staticCommandName(step);
	const args = step.words
		.slice(1)
		.map((word) => staticWordValue(word, (key) => (/^\d+$/u.test(key) ? "arg" : undefined)));
	if (name === "pwd") return args.length === 0;
	if (name === "mktemp") return privateTmp && args.length === 1 && args[0] === "-d";
	return (name === "dirname" || name === "basename") && args.every((arg) => arg !== null);
}

function protectedPart(path: string): boolean {
	return path.split("/").some((part) => ["..", ".git", ".pancode"].includes(part));
}

function localSuffix(word: ShellWord): boolean {
	const suffix = word.parts[1];
	return (
		word.parts.length === 2 &&
		suffix?.kind === "literal" &&
		/^\/[\w./-]+$/u.test(suffix.text) &&
		!protectedPart(suffix.text)
	);
}

/** Prove the entire newly admitted call, including a script the call writes and runs. Unknown syntax keeps the ask. */
export function workerFixture(command: string, scratch = false, body = false): boolean {
	const parsed = readCommand(command).syntax;
	if (!parsed) return false;
	const privateTmp = sandboxAvailability().backend === "bwrap";
	if (scratch && !privateTmp) return false;
	const pins = new Map<string, "script" | "temp" | "other">();
	for (const doc of parsed.heredocs) {
		if (body || !doc.closed || !doc.quoted || !workerFixture(doc.body, false, true)) return false;
	}
	for (const item of parsed.items) {
		if (item.background || item.andOr.ops.includes("||")) return false;
		for (const pipe of item.andOr.pipelines) {
			const [step] = pipe.commands;
			if (!step || pipe.negated || pipe.commands.length !== 1) return false;
			const [pin] = step.assignments;
			if (pin) {
				if (
					step.assignments.length !== 1 ||
					step.words.length ||
					step.redirects.length ||
					item.andOr.pipelines.length !== 1
				)
					return false;
				if (pin.append || pins.has(pin.name) || SCRATCH_SPECIAL.test(pin.name)) return false;
				const [part] = pin.value.parts;
				if (part?.kind !== "command" || !pathHelper(part.script, privateTmp)) return false;
				if (pin.value.parts.length === 1) pins.set(pin.name, part.script === "mktemp -d" ? "temp" : "other");
				else if (part.script === "pwd" && localSuffix(pin.value)) pins.set(pin.name, "script");
				else return false;
				continue;
			}
			const name = staticCommandName(step);
			if (!name || !["echo", "printf", "cat", "mkdir", "touch", "bash", "sh"].includes(name)) return false;
			const shell = name === "bash" || name === "sh";
			if (shell && (scratch || body || !step.words[1] || step.redirects.length)) return false;
			for (const word of [...step.words.slice(1), ...step.redirects.map((r) => r.target)]) {
				const [first] = word.parts;
				if (first?.kind === "param") {
					const pin = pins.get(first.name);
					if (pin === "script" && shell && word === step.words[1] && word.parts.length === 1) continue;
					if (pin === "temp" && first.quoted && localSuffix(word)) continue;
					return false;
				}
				const operand = step.words.includes(word);
				if (
					first?.kind === "command" &&
					name === "echo" &&
					operand &&
					word.parts.length === 1 &&
					pathHelper(first.script, privateTmp)
				)
					continue;
				const value = staticWordValue(word);
				if (value === null || protectedPart(value) || ((name === "printf" || shell) && value.startsWith("-"))) return false;
				const writes = name === "touch" || name === "mkdir" || !operand;
				if (scratch && writes && !value.startsWith("-") && !value.startsWith("/tmp/")) return false;
				if (value.startsWith("/tmp/") && (!privateTmp || canonicalizeRawPath(value, "/") !== value)) return false;
			}
		}
	}
	return true;
}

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
		if (bash.execRecognition !== "unrecognized") return bash;
		if (call.tool !== ToolNames.Bash || !containedShellCall(call, classification, null)) return bash;
		if (bash.kind !== "allow" && !(bash.reasonCode === "bash-command-substitution" && workerFixture(command)))
			return bash;
		return {
			...bash,
			kind: "allow",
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
