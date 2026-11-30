// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import path from "node:path";
import { bashSearchPath } from "../../../core/bash-exec.js";
import { canonicalizePath, createPathWalkMemo } from "../../../core/path-canonical.js";
import { isSameOrDescendant } from "../../../core/path-containment.js";
import { pancodeProjectRoot } from "../../../core/project-root.js";
import { mainSandboxWritableRoots } from "../../../core/sandbox/main-session.js";
import { ToolNames } from "../../../core/tool-names.js";
import { effectiveScratchRoots } from "../../../lib/scratch-roots/scratch-roots.js";
import type { ClassifierCall } from "../action-classifier.js";
import { classify, normalizeCallPaths } from "../action-classifier.js";
import { declaredWrapperReadings } from "../check-prefix.js";
import type { OutwardPlaces } from "../containment.js";
import { SCRATCH_DISPOSABLE_REASON_CODE, SNAPSHOT_RECOVERABLE_REASON_CODE } from "../containment.js";
import { CONFIRMED_POSTURE } from "../contract.js";
import { pathPolicyTargets } from "../policy-bash-paths.js";
import { commandArg } from "../policy-call-args.js";
import {
	containedShellCall,
	reachesOutward,
	runsProjectCommand,
	yoloRequiredSandbox,
} from "../policy-damage-resort.js";
import type { OperatorDefaultScope, OperatorScope, OperatorYoloScope, SafetyPolicyDecision } from "../policy-engine.js";
import {
	holdsAtYolo,
	LOGIN_PATH_PENDING_RULE_ID,
	LOGIN_PATH_PENDING_YOLO_HOLD,
	SCRIPT_UNPLACEABLE_RULE_ID,
	YOLO_ADMITTED_REASON_PREFIX,
	YOLO_SANDBOX_NOT_LEFT,
	YOLO_SANDBOX_REFUSED,
	YOLO_SANDBOX_REFUSED_OUTWARD,
	YOLO_SANDBOX_REQUIRED_RULE_ID,
} from "../policy-floor-scripts.js";
import { type createStartupPathChecker, EXECUTION_TOOLS, startupPathPolicyInput } from "../policy-write-landing.js";
import type { SettingsHomeScope } from "../settings-authority.js";
import { mutationCandidates } from "../skill-authority.js";
import { YOLO_FLOOR_RULE_IDS } from "../yolo-floor.js";
import type { createEngineAuthority } from "./authority.js";
import { baseDecision, gateDecision, resolveVerifyJudgment } from "./decisions.js";
import type { createEngineFloor } from "./floor.js";
import type { createEngineNet } from "./net.js";

export interface EngineScopedDeps {
	cwd: string;
	startupPathHit: ReturnType<typeof createStartupPathChecker>;
	settingsHomes: (scratchRoots: ReadonlyArray<string>) => SettingsHomeScope;
	floorBlock: ReturnType<typeof createEngineFloor>["floorBlock"];
	operatorRuleBlock: ReturnType<typeof createEngineAuthority>["operatorRuleBlock"];
	evaluateCall: ReturnType<typeof createEngineNet>["evaluateCall"];
}

export function createEngineScoped(deps: EngineScopedDeps) {
	const { cwd, startupPathHit, settingsHomes, floorBlock, operatorRuleBlock, evaluateCall } = deps;
	// Operator-authored command catalogs in `.pancode/` keep their read-only block
	// under unconfined yolo too, so a model cannot redefine what verify() or
	// playbook code steps execute.
	const projectCatalogRoots = [
		...new Set([
			path.join(cwd, ".pancode", "verifiers.yaml"),
			path.join(pancodeProjectRoot(cwd, "verifiers.yaml"), ".pancode", "verifiers.yaml"),
			path.join(cwd, ".pancode", "playbooks", "commands.yaml"),
			path.join(
				pancodeProjectRoot(cwd, path.join("playbooks", "commands.yaml")),
				".pancode",
				"playbooks",
				"commands.yaml",
			),
		]),
	];
	const mutatesProjectCatalog = (call: ClassifierCall, callCwd: string, command: string | null): boolean => {
		const targets = pathPolicyTargets(command === null ? call : { tool: ToolNames.Bash, args: { command } }, callCwd);
		const candidates = mutationCandidates(targets, callCwd, command, createPathWalkMemo());
		return candidates.some((candidate) =>
			projectCatalogRoots.some((root) =>
				[candidate.lexical, candidate.resolved].some(
					(location) =>
						isSameOrDescendant(location, root) || (candidate.operation === "delete" && isSameOrDescendant(root, location)),
				),
			),
		);
	};

	/** The command a call runs and the directory it runs from, as the floor and the net judge them. */
	const commandUnderJudgment = (call: ClassifierCall): { callCwd: string; judgedCommand: string | null } => {
		const { callCwd, verifyCommand } = resolveVerifyJudgment(call, cwd);
		return {
			callCwd,
			judgedCommand: call.tool === ToolNames.Bash ? commandArg(call.args) : verifyCommand,
		};
	};

	/**
	 * Where an outward line of a call run from `callCwd` would run, and every tree the main-session sandbox
	 * lets a contained command write, as written and with links resolved.
	 */
	const outwardPlaces = (scope: OperatorYoloScope, callCwd: string): OutwardPlaces => {
		const workspace = canonicalizePath(cwd) ?? cwd;
		const roots = mainSandboxWritableRoots(workspace, effectiveScratchRoots(scope.scratchRoots, cwd));
		return {
			workspace,
			fileRoots: [...new Set(roots.flatMap((root) => [root, canonicalizePath(root) ?? root]))],
			cwd: canonicalizePath(callCwd) ?? callCwd,
			searchPath: bashSearchPath(),
		};
	};

	/**
	 * A call under the operator's yolo, judged the skip-permissions way (#407).
	 * What holds: the run's ceilings (write roots, an invalid approved policy,
	 * a required sandbox the host lacks), the yolo floor and operator-authored
	 * rules. Every other ask and block the net would raise is admitted, and the
	 * allow keeps the rail it passed over in its reasons for the audit.
	 */
	const evaluateTrueYolo = (
		rawCall: ClassifierCall,
		posture: string | undefined,
		scope: OperatorYoloScope,
	): SafetyPolicyDecision => {
		const call = normalizeCallPaths(rawCall);
		const { callCwd, judgedCommand } = commandUnderJudgment(call);
		const base = baseDecision(call, classify(call), callCwd, posture, judgedCommand);
		const homes = settingsHomes(effectiveScratchRoots(scope.scratchRoots, cwd));
		const scanned = floorBlock(call, callCwd, judgedCommand, false, homes);
		// Unconfined yolo has no judge, and a script the floor cannot place or read is never refused outright (row 215), so
		// it runs as it did before.
		const floor = scanned?.ruleId === SCRIPT_UNPLACEABLE_RULE_ID ? null : scanned;
		// Unconfined yolo has no judge and admits every ask, so a call whose sourced file is unknown yet is held instead.
		if (floor?.ruleId === LOGIN_PATH_PENDING_RULE_ID)
			return gateDecision("block", base, { ...floor, reasons: [...floor.reasons, LOGIN_PATH_PENDING_YOLO_HOLD] });
		if (floor !== null) return gateDecision("block", base, floor);
		if (scope.worker === true && !EXECUTION_TOOLS.has(call.tool) && call.tool !== ToolNames.RunScript) {
			const targets = pathPolicyTargets(call, callCwd);
			const hit = startupPathHit(call, mutationCandidates(targets, callCwd, null, createPathWalkMemo()));
			if (hit !== null) return gateDecision("block", base, startupPathPolicyInput(hit));
		}
		const held: string[] = [];
		const required = yoloRequiredSandbox(rawCall, call, base.classification, judgedCommand, scope, () => ({
			...outwardPlaces(scope, callCwd),
			held,
		}));
		if (required === "refused" || required === "unsandboxed") {
			return gateDecision("block", base, {
				ruleId: YOLO_SANDBOX_REQUIRED_RULE_ID,
				reasonCode: YOLO_SANDBOX_REQUIRED_RULE_ID,
				reasons: [
					required === "unsandboxed"
						? YOLO_SANDBOX_NOT_LEFT
						: reachesOutward(call, base.classification, judgedCommand)
							? `${YOLO_SANDBOX_REFUSED_OUTWARD}${held.length > 0 ? `; this one stays inside because ${held.join("; ")}` : ""}`
							: YOLO_SANDBOX_REFUSED,
				],
				policySource: "builtin-classifier",
			});
		}
		const normal = evaluateCall(rawCall, posture, undefined, homes);
		if (normal.kind === "allow" || holdsAtYolo(normal)) return normal;
		if (
			normal.kind === "block" &&
			normal.reasonCode === "path-policy:readOnlyPaths" &&
			mutatesProjectCatalog(call, callCwd, judgedCommand)
		) {
			return normal;
		}
		const operator = operatorRuleBlock(call, callCwd, judgedCommand);
		if (operator !== null)
			return gateDecision(
				"block",
				{ ...base, classification: normal.classification, actionClass: normal.actionClass },
				operator,
			);
		const { rejection: _rejection, match: _match, ...rest } = normal;
		return {
			...rest,
			kind: "allow",
			reasonCode: `${YOLO_ADMITTED_REASON_PREFIX}${normal.reasonCode}`,
			reasons: [
				...normal.reasons,
				`yolo admits this call: ${normal.ruleId ?? normal.reasonCode} would ${normal.kind} at default and does not hold at yolo`,
			],
			// What the net could not read through is what System One's yolo gate records.
			...(normal.actionClass === "execute" ? { execRecognition: "unrecognized" as const } : {}),
		};
	};

	/**
	 * A call of the operator's own session at autonomy default (Phase 2c): the
	 * yolo floor first, then the net with damage control re-sorted and, for a
	 * contained call, the rails that exist only because PanCode cannot see what a
	 * command does left to the sandbox.
	 */
	const evaluateOperatorDefault = (
		rawCall: ClassifierCall,
		posture: string | undefined,
		scope: OperatorDefaultScope,
	): SafetyPolicyDecision => {
		const call = normalizeCallPaths(rawCall);
		const classification = classify(call);
		const { callCwd, judgedCommand } = commandUnderJudgment(call);
		const floor = floorBlock(
			call,
			callCwd,
			judgedCommand,
			false,
			settingsHomes(effectiveScratchRoots(scope.scratchRoots, cwd)),
		);
		const pending =
			floor?.ruleId === LOGIN_PATH_PENDING_RULE_ID || floor?.ruleId === SCRIPT_UNPLACEABLE_RULE_ID ? floor : null;
		if (floor !== null && pending === null)
			return gateDecision("block", baseDecision(call, classification, callCwd, posture, judgedCommand), floor);
		const leavesSandbox = scope.sandbox && call.args?.unsandboxed === true && runsProjectCommand(call, judgedCommand);
		const normal = evaluateCall(rawCall, posture, {
			scratchRoots: effectiveScratchRoots(scope.scratchRoots, cwd),
			contained: scope.sandbox && containedShellCall(call, classification, judgedCommand),
			snapshots: scope.snapshots,
			...(scope.readOnly === true ? { readOnly: true as const } : {}),
			...(leavesSandbox ? { leavesSandbox: true as const } : {}),
		});
		// The floor could not place the sourced file yet, or could not place or read a script the call runs: whatever the net
		// would block stays blocked, an ask the net raises keeps its rule (leaving the sandbox, an operator-only change, a
		// damage-control finding) with this reason added, and an allow asks, so the safety judge decides it rather than the
		// launching PATH or an unread script. An operator's approval of this exact call already answered it. A contained
		// call stays contained if it runs.
		if (pending === null || normal.kind === "block") return normal;
		if (normal.kind === "ask" || posture === CONFIRMED_POSTURE)
			return { ...normal, reasons: [...normal.reasons, ...pending.reasons] };
		const { rejection: _rejection, match: _match, ...rest } = normal;
		return gateDecision("ask", rest, {
			...pending,
			...(normal.shellSandbox !== undefined ? { shellSandbox: normal.shellSandbox } : {}),
		});
	};

	/**
	 * The workspace `.git` floor rule (row 261) holds at every level, so a call judged without the operator's scope (a
	 * worker, a grant, a bare evaluation) meets it too; a call that already blocks keeps its own reason.
	 */
	const unscopedWorkspaceGit = (
		rawCall: ClassifierCall,
		normal: SafetyPolicyDecision,
		posture: string | undefined,
	): SafetyPolicyDecision => {
		if (normal.kind === "block" || (rawCall.tool !== ToolNames.Bash && rawCall.tool !== ToolNames.RunScript))
			return normal;
		const call = normalizeCallPaths(rawCall);
		const { callCwd, judgedCommand } = commandUnderJudgment(call);
		// The scoped floor's own reading, the scripts the call runs included, narrowed to the `.git` rule.
		const floor = floorBlock(call, callCwd, judgedCommand, true);
		if (floor === null || floor.ruleId !== YOLO_FLOOR_RULE_IDS.workspaceGit) return normal;
		return gateDecision("block", baseDecision(call, normal.classification, callCwd, posture, judgedCommand), floor);
	};

	const evaluateScoped = (
		rawCall: ClassifierCall,
		posture: string | undefined,
		scope: OperatorScope | undefined,
	): SafetyPolicyDecision => {
		const decision = evaluateScopedReading(rawCall, posture, scope);
		const command = rawCall.tool === ToolNames.Bash ? commandArg(rawCall.args) : null;
		if (command === null || decision.kind === "block") return decision;
		// FX-46: a declared validation wrapper runs the rest of its line, so what it runs is judged as if written bare,
		// and the strictest reading stands; readings at the same verdict merge. An undeclared script stays opaque.
		const { callCwd } = commandUnderJudgment(normalizeCallPaths(rawCall));
		let result = decision;
		for (const inner of declaredWrapperReadings(command, callCwd)) {
			const through = evaluateScopedReading({ ...rawCall, args: { ...rawCall.args, command: inner } }, posture, scope);
			result = mergedWrapperReading(result, through, inner);
			if (result.kind === "block") break;
		}
		return result;
	};

	/**
	 * The call as judged so far (`current`, the command as written first) merged with a wrapper-stripped reading, never
	 * looser than either (row 261): the stricter verdict names the call (its rule, reason code and match). On a tie the
	 * reading already standing keeps its classification, and a stripped reading names the call only by a rule the standing
	 * one lacks, never by a code admission treats more kindly (`snapshot-recoverable`). Reasons are the union; a snapshot requirement and an unrecognized command from
	 * either reading stay, as does a test runner's consent. The sandbox is the standing reading's on a tie, since one
	 * added to an allow would let admission run it unasked, and on an escalation the stricter reading's, or the standing
	 * one's when it names none, the read-only box first.
	 */
	const mergedWrapperReading = (
		current: SafetyPolicyDecision,
		through: SafetyPolicyDecision,
		inner: string,
	): SafetyPolicyDecision => {
		const rank = (kind: SafetyPolicyDecision["kind"]) => (kind === "block" ? 2 : kind === "ask" ? 1 : 0);
		const escalates = rank(through.kind) > rank(current.kind);
		const own = escalates ? through : current;
		const other = escalates ? current : through;
		const note = `a declared validation wrapper runs the rest of its line, judged as ${inner.trim()}`;
		const reasons = [...new Set([...(escalates ? [note] : []), ...own.reasons, ...other.reasons])];
		const boxes = escalates ? [through.shellSandbox, current.shellSandbox] : [current.shellSandbox];
		const present = boxes.filter((box) => box !== undefined);
		const shellSandbox = present.find((box) => box.readOnly === true) ?? present[0];
		const rest: SafetyPolicyDecision = { ...own };
		delete rest.shellSandbox;
		delete rest.execRecognition;
		// On a tie the standing reading keeps its classification; the stripped one names the call only when it names a
		// rule the standing one does not (a damage-control or path match), or the standing code is one admission runs
		// unasked, and never with such a code itself.
		const kindly = (reading: SafetyPolicyDecision) =>
			reading.reasonCode === SNAPSHOT_RECOVERABLE_REASON_CODE || reading.reasonCode === SCRATCH_DISPOSABLE_REASON_CODE;
		const specific = (reading: SafetyPolicyDecision) =>
			reading.match !== undefined || reading.reasonCode.includes("damage-control:");
		const renames =
			!escalates &&
			through.kind === current.kind &&
			!kindly(through) &&
			(kindly(current) || (specific(through) && !specific(current)));
		if (renames) {
			delete rest.ruleId;
			delete rest.match;
			rest.reasonCode = through.reasonCode;
			if (through.ruleId !== undefined) rest.ruleId = through.ruleId;
			if (through.match !== undefined) rest.match = through.match;
		}
		const execRecognition =
			current.execRecognition === "unrecognized" || through.execRecognition === "unrecognized"
				? ("unrecognized" as const)
				: own.execRecognition;
		return {
			...rest,
			...(shellSandbox !== undefined ? { shellSandbox } : {}),
			...(execRecognition !== undefined ? { execRecognition } : {}),
			...(current.command !== undefined ? { command: current.command } : {}),
			...(current.recoverable === true || through.recoverable === true ? { recoverable: true as const } : {}),
			...(current.runsWorkspaceCode === true || through.runsWorkspaceCode === true
				? { runsWorkspaceCode: true as const }
				: {}),
			reasons,
		};
	};

	const evaluateScopedReading = (
		rawCall: ClassifierCall,
		posture: string | undefined,
		scope: OperatorScope | undefined,
	): SafetyPolicyDecision => {
		if (scope?.level === "default") return evaluateOperatorDefault(rawCall, posture, scope);
		const decision =
			scope === undefined
				? unscopedWorkspaceGit(rawCall, evaluateCall(rawCall, posture), posture)
				: evaluateTrueYolo(rawCall, posture, scope);
		// A command the operator's yolo admitted under `safety.sandbox: required`
		// runs in the main-session sandbox, whatever stage allowed it (#419, #407).
		if (decision.kind !== "allow" || scope?.scriptSandbox !== "sandboxed") return decision;
		const call = normalizeCallPaths(rawCall);
		const { callCwd, judgedCommand } = commandUnderJudgment(call);
		const places = () => outwardPlaces(scope, callCwd);
		if (yoloRequiredSandbox(rawCall, call, classify(call), judgedCommand, scope, places) !== "sandboxed") return decision;
		const shellSandbox = {
			workspace: canonicalizePath(cwd) ?? cwd,
			scratchRoots: effectiveScratchRoots(scope.scratchRoots, cwd),
		};
		return { ...decision, shellSandbox };
	};

	return { evaluateScoped, evaluateOperatorDefault };
}
