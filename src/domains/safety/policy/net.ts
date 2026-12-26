// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import path from "node:path";
import {
	createPathWalkMemo,
	freeComputers,
	type PathWalkMemo,
	resolveOperand,
	wayToAnother,
} from "../../../core/path-canonical.js";
import { projectLookupDirs } from "../../../core/project-root.js";
import { ToolNames } from "../../../core/tool-names.js";
import { OTHER_COMPUTER_RULE_ID, otherComputerText } from "../../../core/views/approval-words.js";
import { autonomyAskRejection } from "../../../lib/autonomy/autonomy.js";
import { renderAllowedTargetValue } from "../../../lib/call-target/call-target.js";
import { expandPath } from "../../../tools/path-utils.js";
import type { ClassifierCall } from "../action-classifier.js";
import { bashDeleteReasons, classify, normalizeCallPaths, resolveScratchDeleteOperands } from "../action-classifier.js";
import { placesNamed } from "../call-consequence.js";
import { readCommand } from "../command-reading.js";
import {
	GIT_CONTROL_FILE_RULE_ID,
	gitControlFileReason,
	SCRATCH_DISPOSABLE_REASON_CODE,
	SNAPSHOT_RECOVERABLE_REASON_CODE,
} from "../containment.js";
import { CONFIRMED_POSTURE } from "../contract.js";
import type { DamageControlMatch } from "../damage-control.js";
import { exceedsGitShellNestingDepth, invokesUnknownGitSubcommand } from "../git-policy.js";
import { evaluatePathPolicy } from "../path-policy.js";
import { evaluateBashPolicy } from "../policy-bash-net.js";
import { operatorAuthorityTargets, pathPolicyTargets } from "../policy-bash-paths.js";
import { bashCwdArg, commandArg, hasShellOperators, pathArg } from "../policy-call-args.js";
import {
	CONTAINED_REASON,
	DEFAULT_RESORTED_REASON,
	DELETE_WITHOUT_SNAPSHOT_RULE_ID,
	deletesNeedingSnapshot,
	deletesOnlyScratch,
	effectiveClassification,
	LONE_DELETE,
	LONE_GIT_DISCARD,
	matchSourcedRule,
	OPERATOR_ONLY_ASKS,
	SCRATCH_DISPOSABLE_REASON,
	SNAPSHOT_RECOVERABLE_REASON,
} from "../policy-damage-resort.js";
import { damageControlScans } from "../policy-damage-scans.js";
import type { DeferredAsk, SafetyPolicyDecision, SourcedRule } from "../policy-engine.js";
import { RG_WALK_BUDGET } from "../policy-read-only-inspectors.js";
import {
	type createGitControlChecker,
	type createStartupPathChecker,
	EXECUTION_TOOLS,
	evaluateWriteRoots,
	isWriteConfinementEscape,
	outsideExistingTypedMutationTarget,
	scratchRootWrite,
	startupPathPolicyInput,
} from "../policy-write-landing.js";
import type { LoadedProjectSafetyPolicy } from "../project-policy.js";
import {
	isReadScopeTool,
	type ReadScopeExemptRoot,
	readScopeEscape,
	readScopeExemptRoots,
	readScopeSpellings,
} from "../read-scope.js";
import { HUB_CONFIRM_RULE_ID, PROJECT_SETTINGS_CONFIRM_RULE_ID, ROUTING_PIN_HINT } from "../routing-settings.js";
import { SANDBOX_ESCAPE_REASON, SANDBOX_ESCAPE_RULE_ID } from "../sandbox-escape.js";
import type { SettingsHomeScope } from "../settings-authority.js";
import { candidatesReachAny, type MutationCandidate, mutationCandidates } from "../skill-authority.js";
import {
	hasChainedHubOperators,
	invokesExtensionPackageCode,
	invokesPancodeSkillMutation,
} from "../skill-mutation-commands.js";
import type { createEngineAuthority } from "./authority.js";
import { allowDecision, baseDecision, type DecisionBase, gateDecision, resolveVerifyJudgment } from "./decisions.js";
import type { EnginePathPolicies } from "./paths.js";
import type { createEngineResort, DefaultResort } from "./resort.js";

interface EngineNetDeps {
	cwd: string;
	writeRootCwd: string;
	writeRoots: ReadonlyArray<string>;
	writeRootsOsConfined: boolean;
	workerSandboxContained: boolean;
	gitControls: ReturnType<typeof createGitControlChecker>;
	startupPathHit: ReturnType<typeof createStartupPathChecker>;
	settingsHomes: (scratchRoots: ReadonlyArray<string>) => SettingsHomeScope;
	readExemptRoots: ReadonlyArray<ReadScopeExemptRoot>;
	projectPolicy: LoadedProjectSafetyPolicy;
	sourcedRules: ReadonlyArray<SourcedRule>;
	paths: EnginePathPolicies;
	authorityBlock: ReturnType<typeof createEngineAuthority>["authorityBlock"];
	ownedResourceBlock: ReturnType<typeof createEngineAuthority>["ownedResourceBlock"];
	resortDamageControl: ReturnType<typeof createEngineResort>["resortDamageControl"];
	workerContainedUnrecognized: ReturnType<typeof createEngineResort>["workerContainedUnrecognized"];
	settleDefault: ReturnType<typeof createEngineResort>["settleDefault"];
}

/**
 * Before another computer hears of a call, the user says yes, each time: Windows sends it the user's name. Free of that
 * are the workspace, the rest of the computer it lies on and the roots given to the call.
 */
function otherComputerAsk({ cwd, writeRootCwd, writeRoots }: EngineNetDeps) {
	const free = freeComputers(cwd);
	const freeRoots = [
		...readScopeExemptRoots(cwd),
		...writeRoots.map((root) => ({ path: path.resolve(writeRootCwd, root), operatorOwned: false })),
	];
	/** The first place outside the free ones, with why it is asked about. Only this judgement knows; the cards look nowhere. */
	const firstAway = (call: ClassifierCall, memo: PathWalkMemo): { raw: string; why: string } | undefined => {
		for (const { raw, base } of placesNamed(call, cwd)) {
			for (const spelling of readScopeSpellings(raw, base, memo)) {
				const way = wayToAnother(spelling, base, free);
				if (way?.computer === undefined || readScopeEscape(spelling, base, cwd, freeRoots, memo) === null) continue;
				// A link leads off the drive or share the call names.
				const linked = path.parse(resolveOperand(base, expandPath(raw))).root !== path.parse(way.at ?? "").root;
				const link = linked ? renderAllowedTargetValue(raw) : null;
				return { raw, why: otherComputerText(renderAllowedTargetValue(way.computer), link) };
			}
		}
		return undefined;
	};
	return (
		decision: SafetyPolicyDecision,
		call: ClassifierCall,
		base: DecisionBase,
		posture: string | undefined,
		memo: PathWalkMemo,
	): SafetyPolicyDecision => {
		if (process.platform !== "win32" || posture === "yolo" || posture === CONFIRMED_POSTURE) return decision;
		if (decision.kind === "block" || (decision.kind === "ask" && OPERATOR_ONLY_ASKS.has(decision.ruleId ?? "")))
			return decision;
		const away = firstAway(call, memo);
		if (away === undefined) return decision;
		return {
			...gateDecision("ask", base, {
				ruleId: OTHER_COMPUTER_RULE_ID,
				reasonCode: OTHER_COMPUTER_RULE_ID,
				reasons: [away.why, `read-path-outside-workspace: ${away.raw}`, ...decision.reasons],
				policySource: "builtin-classifier",
				readScope: "outside-workspace",
			}),
			rejection: autonomyAskRejection("default", call.tool, base.actionClass, "local", true),
		};
	};
}

export function createEngineNet(deps: EngineNetDeps) {
	const {
		cwd,
		writeRootCwd,
		writeRoots,
		writeRootsOsConfined,
		workerSandboxContained,
		gitControls,
		startupPathHit,
		settingsHomes,
		readExemptRoots,
		projectPolicy,
		sourcedRules,
		paths,
		authorityBlock,
		ownedResourceBlock,
		resortDamageControl,
		workerContainedUnrecognized,
		settleDefault,
	} = deps;
	// Resolve project lookup directories once at engine construction so per-call
	// admission keeps zero extra filesystem walks (admission-fs-ops).
	const projectRoots = projectLookupRoots(cwd);
	const askAboutOtherComputer = otherComputerAsk(deps);

	/**
	 * The net for one call. `resort` is the operator's own default (Phase 2c):
	 * damage control a snapshot can undo yields, a former hard block waits as
	 * an ask until the hard rails after it have spoken, and a contained call
	 * meets no ask for what its command text hides.
	 */
	const evaluateCall = (
		rawCall: ClassifierCall,
		posture: string | undefined,
		resort?: DefaultResort,
		homes: SettingsHomeScope | null = resort === undefined ? null : settingsHomes(resort.scratchRoots),
		sharedWalkMemo?: PathWalkMemo,
	): SafetyPolicyDecision => {
		const walkMemo = sharedWalkMemo ?? createPathWalkMemo();
		const call = normalizeCallPaths(rawCall);
		const rawClassification = scratchRootWrite(classify(call, walkMemo), call, resort?.scratchRoots);
		const command = commandArg(call.args);
		// Resolve verify exactly as the tool does: the check id alone is not the
		// command when the model also supplied argv. Scan and admit that full argv.
		const { callCwd, resolvedCheckCwd, verifyArgv, verifyCommand } = resolveVerifyJudgment(call, cwd);
		const scans = (verifyCommand !== null ? [verifyCommand] : damageControlScans(call, rawClassification)).filter(
			(scan) => scan !== "",
		);
		const hit = scans.length > 0 ? matchSourcedRule(scans, sourcedRules) : null;
		const sorted = resort === undefined ? null : resortDamageControl(scans, rawClassification, command, resort);
		const classification = sorted?.classification ?? effectiveClassification(rawClassification, hit?.match);

		// Verify carries no command argument; the resolved argv is what runs, and
		// a refusal or audit row names it.
		const base = baseDecision(call, classification, callCwd, posture, command ?? verifyCommand);

		// Worker write-root containment (Slice C). A write-class tool whose
		// target escapes every permitted root is a final block, ranked ahead of
		// the git/system-modify/path-policy rails so an out-of-root write reports
		// "write-root" even when the classifier escalated it to system_modify
		// (e.g. a write outside cwd). No-op unless the run carries writeRoots.
		const writeRootReason = evaluateWriteRoots(writeRoots, writeRootCwd, call);
		if (writeRootReason !== null) {
			return gateDecision("block", base, {
				ruleId: "write-root",
				reasonCode: "write-root",
				reasons: [writeRootReason],
				policySource: "builtin-classifier",
			});
		}

		// Write-confinement is only honest if the run cannot escape the roots by
		// running an arbitrary command or spawning an unconfined child. Under
		// active writeRoots, execute-class tools (bash, verify, which run project
		// scripts) and dispatch (which spawns a worker not bound to these roots)
		// are blocked outright: they can mutate the filesystem outside the roots.
		if (writeRoots.length > 0 && isWriteConfinementEscape(call, classification.actionClass, writeRootsOsConfined)) {
			return gateDecision("block", base, {
				ruleId: "write-root",
				reasonCode: "write-root",
				reasons: [
					`tool '${call.tool}' (${classification.actionClass}) can mutate the filesystem outside the permitted write roots and is blocked under write-root confinement`,
				],
				policySource: "builtin-classifier",
			});
		}
		if (resolvedCheckCwd instanceof Error) {
			return gateDecision("block", base, {
				ruleId: "verify-cwd-invalid",
				reasonCode: "verify-cwd-invalid",
				reasons: [resolvedCheckCwd.message],
				policySource: "builtin-classifier",
			});
		}

		// Fail closed on deeply nested sh/bash -c or !shell git aliases BEFORE damage-control
		// so a matched inner rule cannot mask the refusal at unconfined yolo.
		const inspectedCommand = call.tool === ToolNames.Bash ? command : verifyCommand;
		if (inspectedCommand !== null && exceedsGitShellNestingDepth(inspectedCommand)) {
			return gateDecision("block", base, {
				ruleId: "nested-shell-depth",
				reasonCode: "nested-shell-depth",
				reasons: [
					"nested sh/bash -c scripts or git !shell aliases exceed the maximum inspection depth of 3; run the inner command directly",
				],
				policySource: "builtin-classifier",
			});
		}

		// An explicit `ask: true` damage-control rule is an authored
		// confirm rail and takes precedence over classifier escalation for
		// the same command (sd-01 M3). Without this, the unconditional
		// git_destructive block made every authored git ask rule dead
		// config. Commands matched only by classifier patterns, and rules
		// with `block: true`, stay hard blocks. The ask rail itself runs
		// only after the fail-closed and path-policy blocks below: hard
		// blocks always win, and the ask rail decides among survivors.
		// The operator's default judged every rule in resortDamageControl.
		const askHit = sorted === null ? (hit?.match.ask === true && hit.match.block !== true ? hit : null) : sorted.askRule;
		let deferred: DeferredAsk | null = sorted?.ask ?? null;
		if (
			sorted === null &&
			askHit === null &&
			(classification.actionClass === "git_destructive" ||
				hit?.match.actionClass === "git_destructive" ||
				hit?.match.block === true)
		) {
			const blockInput: DeferredAsk = {
				reasonCode: hit ? `damage-control:${hit.match.ruleId}` : "classification:git_destructive",
				reasons: [...classification.reasons, ...(hit ? [hit.match.reason] : [])],
				policySource: hit?.source ?? "damage-control:base",
			};
			if (hit?.match.ruleId !== undefined) blockInput.ruleId = hit.match.ruleId;
			if (hit?.match !== undefined) blockInput.match = hit.match;
			return gateDecision("block", base, blockInput);
		}

		// A delete is judged by where it lands, at every autonomy level, after the
		// authored rules so a named catastrophic rule reports itself. The
		// flag rules this replaces let `rm -v -r /` through, blocked scratch
		// cleanup, and taught the model that dropping `-f` got around a block.
		// The operator's default places deletes inside the scratch roots like
		// ones inside the workspace, and asks for any other instead of refusing.
		const deleteReasons =
			command === null ? [] : bashDeleteReasons(command, bashCwdArg(call.args), resort?.scratchRoots, walkMemo);
		if (deleteReasons.length > 0) {
			const match: DamageControlMatch = {
				ruleId: DELETE_TARGET_RULE_ID,
				reason: `matched ${DELETE_TARGET_RULE_ID}: ${DELETE_TARGET_RULE_DESCRIPTION}`,
				actionClass: "system_modify",
				block: true,
			};
			const input: DeferredAsk = {
				ruleId: DELETE_TARGET_RULE_ID,
				reasonCode: `damage-control:${DELETE_TARGET_RULE_ID}`,
				reasons: [...deleteReasons, match.reason],
				match,
				policySource: "damage-control:base",
			};
			if (resort === undefined) return gateDecision("block", base, input);
			deferred =
				deferred === null
					? { ...input, reasons: [...input.reasons, DEFAULT_RESORTED_REASON] }
					: { ...deferred, reasons: [...deleteReasons, ...deferred.reasons] };
		}
		// A delete inside the workspace is undone only by the workspace snapshot
		// taken before it: without one the operator's default asks for it even
		// when contained, and with one the call is refused if that snapshot fails.
		const scratchProjection =
			resort === undefined || command === null ? null : resolveScratchDeleteOperands(command).command;
		const workspaceDeletes = scratchProjection === null ? [] : deletesNeedingSnapshot(scratchProjection, cwd);
		if (resort !== undefined && !resort.snapshots && workspaceDeletes.length > 0) {
			const reason = `deletes ${workspaceDeletes.slice(0, 3).join(", ")} with no workspace snapshot to undo it: the workspace is not a git work tree or safety.snapshots is off`;
			deferred =
				deferred === null
					? {
							ruleId: DELETE_WITHOUT_SNAPSHOT_RULE_ID,
							reasonCode: DELETE_WITHOUT_SNAPSHOT_RULE_ID,
							reasons: [reason],
							policySource: "builtin-classifier",
						}
					: { ...deferred, reasons: [...deferred.reasons, reason] };
		}
		// Leaving the sandbox is what containment exists to bound: a recognized
		// command asks for it too, so the judge reads the operator's request
		// first and an escape the operator named passes.
		if (resort?.leavesSandbox === true) {
			deferred =
				deferred === null
					? {
							ruleId: SANDBOX_ESCAPE_RULE_ID,
							reasonCode: SANDBOX_ESCAPE_RULE_ID,
							reasons: [SANDBOX_ESCAPE_REASON],
							policySource: "builtin-classifier",
						}
					: { ...deferred, reasons: [...deferred.reasons, SANDBOX_ESCAPE_REASON] };
		}
		// A delete that lands only inside scratch roots is disposable, and no workspace snapshot covers it.
		const scratchOnly =
			resort !== undefined &&
			scratchProjection !== null &&
			workspaceDeletes.length === 0 &&
			deletesOnlyScratch(scratchProjection, resort.scratchRoots);
		// Any git subcommand outside standard Git builtins is treated as an alias of unknown meaning
		// and takes the workspace snapshot at default, closing every alias-definition route in one rule.
		const unknownGitAlias = command !== null && invokesUnknownGitSubcommand(command);
		// Every decision below settles the operator's default when it applies.
		const settle = (judged: SafetyPolicyDecision): SafetyPolicyDecision => {
			const decision = askAboutOtherComputer(judged, call, base, posture, walkMemo);
			return resort === undefined
				? decision
				: settleDefault(
						decision,
						base,
						deferred,
						resort,
						((sorted?.recoverable ?? null) !== null && !scratchOnly) || workspaceDeletes.length > 0 || unknownGitAlias,
					);
		};

		if (!projectPolicy.valid && EXECUTION_TOOLS.has(call.tool)) {
			return gateDecision("block", base, invalidProjectPolicyInput(projectPolicy));
		}

		// Editing active instructions is an operator privilege at every autonomy
		// level, in both the coordinator and the shared worker safety contract.
		const mutationCommand = call.tool === ToolNames.Bash ? command : verifyCommand;
		const scannedCommand = mutationCommand;
		// Reuse the canonical authority boundary scan for parent deletions,
		// shell cwd changes and aliases that a literal path-policy lookup misses.
		// Every authority check judges the same targets, so they share one
		// resolution and one walk memo, both dropped when this call is decided.
		const targets = pathPolicyTargets(
			verifyCommand === null ? call : { tool: ToolNames.Bash, args: { command: verifyCommand } },
			callCwd,
		);
		const candidates = mutationCandidates(
			resort === undefined || mutationCommand === null ? targets : operatorAuthorityTargets(targets, mutationCommand),
			callCwd,
			mutationCommand,
			walkMemo,
		);
		const authority = authorityBlock(
			call,
			callCwd,
			mutationCommand,
			candidates,
			walkMemo,
			resort === undefined ? paths.pathPolicy : paths.operatorDeletePolicy(),
			homes,
			resort !== undefined,
		);
		if (authority !== null) {
			const blockInput: DeferredAsk = { ruleId: authority.reasonCode, ...authority };
			if (authority.policySource === "project-policy") {
				if (projectPolicy.hash !== null) blockInput.policyHash = projectPolicy.hash;
				if (projectPolicy.path !== null) blockInput.projectPolicyPath = projectPolicy.path;
			}
			return gateDecision("block", base, blockInput);
		}
		const startupPath = startupPathHit(call, candidates, resort?.scratchRoots);
		if (startupPath !== null) {
			const input = startupPathPolicyInput(startupPath);
			return settle(posture === CONFIRMED_POSTURE ? allowDecision(base, input) : gateDecision("ask", base, input));
		}
		// The contained shell cannot write the repository's hooks, config or git
		// dir pointers, so under the operator's default a typed write asks for
		// them too and the safety judge weighs it against the operator's intent.
		const gitControl = resort === undefined ? null : gitControls.hit(call, candidates);
		if (gitControl !== null) {
			const input = {
				ruleId: GIT_CONTROL_FILE_RULE_ID,
				reasonCode: GIT_CONTROL_FILE_RULE_ID,
				reasons: [gitControlFileReason(gitControl)],
				policySource: "builtin-classifier" as const,
			};
			return settle(posture === "confirmed" ? allowDecision(base, input) : gateDecision("ask", base, input));
		}
		// Project settings and project PanCode configuration (mcp.yaml, hooks.yaml)
		// are operator-owned. Checked ahead of outside-file-replacement so edits
		// from a subdirectory targeting the repository root's `.pancode/` always
		// ask under project-settings-confirm across every autonomy mode.
		const projectMutation = projectSettingsConfirmInput(projectRoots, candidates);
		if (projectMutation !== null) return settle(confirmDecision(base, projectMutation, posture));
		const outsideReplacement = outsideExistingTypedMutationTarget(call, cwd, classification, posture);
		if (outsideReplacement !== null) {
			const input = {
				ruleId: "outside-file-replacement",
				reasonCode: "outside-file-replacement",
				reasons: [
					`Existing file '${outsideReplacement}' lies outside the workspace; replacing its contents requires operator approval`,
				],
				policySource: "builtin-classifier" as const,
			};
			return settle(posture === "confirmed" ? allowDecision(base, input) : gateDecision("ask", base, input));
		}

		// Managed hub changes can be authorized only by the operator, at both
		// default and yolo. Checked ahead of bash-hidden-quoting so ANSI-C/locale
		// quoting in the same command cannot shadow the operator-only ask.
		if (mutationCommand !== null && invokesPancodeSkillMutation(mutationCommand)) {
			if (hasChainedHubOperators(mutationCommand)) return gateDecision("block", base, hubChainedBlockInput());
			return settle(confirmDecision(base, hubConfirmInput(posture, mutationCommand), posture));
		}

		// A contained call runs in the main-session sandbox, which bounds what
		// hidden quoting could reach, so only an uncontained one asks for it.
		if (
			scannedCommand !== null &&
			posture !== "confirmed" &&
			resort?.contained !== true &&
			readCommand(scannedCommand).deep.some((token) => token.hiddenContent)
		) {
			return settle(
				gateDecision("ask", base, {
					ruleId: "bash-hidden-quoting",
					reasonCode: "bash-hidden-quoting",
					reasons: ["ambiguous ANSI-C escapes or locale quoting require one-shot operator confirmation"],
					policySource: "builtin-command-allowlist",
					execRecognition: "unrecognized",
				}),
			);
		}

		// The authored ask rail (sd-01 M3) decides only among calls that
		// survived every hard block above. A confirmed posture admits the
		// matched command; an unconfirmed one parks it for confirmation.
		if (askHit !== null && posture !== "confirmed") {
			return settle(
				gateDecision("ask", base, {
					ruleId: askHit.match.ruleId,
					reasonCode: `damage-control:${askHit.match.ruleId}`,
					reasons: [...classification.reasons, askHit.match.reason, "damage-control rule requires confirmation"],
					policySource: askHit.source,
					match: askHit.match,
				}),
			);
		}
		if (askHit !== null && posture === "confirmed") {
			return settle(
				allowDecision(base, {
					ruleId: askHit.match.ruleId,
					reasonCode: `damage-control:${askHit.match.ruleId}`,
					reasons: [...classification.reasons, askHit.match.reason, "damage-control rule confirmed by operator"],
					policySource: askHit.source,
					match: askHit.match,
				}),
			);
		}

		// A lone worktree discard, or a lone delete the judge placed inside the
		// workspace or a scratch root, runs under the operator's default as soon
		// as the snapshot that undoes it is taken; it runs nothing else.
		const undone = sorted?.recoverable ?? null;
		const lone = command !== null && !hasShellOperators(command) && !/[$`]/u.test(command);
		const loneDiscard = lone && undone !== null && LONE_GIT_DISCARD.test(command?.trim() ?? "");
		const loneDelete = lone && resort?.snapshots === true && deferred === null && LONE_DELETE.test(command?.trim() ?? "");
		if (loneDelete && !loneDiscard && scratchOnly) {
			return settle(
				allowDecision(base, {
					ruleId: undone?.match?.ruleId ?? SCRATCH_DISPOSABLE_REASON_CODE,
					reasonCode: SCRATCH_DISPOSABLE_REASON_CODE,
					reasons: [...classification.reasons, SCRATCH_DISPOSABLE_REASON],
					policySource: "damage-control:base",
					execRecognition: "recognized",
					...(undone?.match !== null && undone?.match !== undefined ? { match: undone.match } : {}),
				}),
			);
		}
		if (loneDiscard || loneDelete) {
			return settle(
				allowDecision(base, {
					ruleId: undone?.match?.ruleId ?? SNAPSHOT_RECOVERABLE_REASON_CODE,
					reasonCode: SNAPSHOT_RECOVERABLE_REASON_CODE,
					reasons: [...classification.reasons, SNAPSHOT_RECOVERABLE_REASON],
					policySource: "damage-control:base",
					execRecognition: "recognized",
					recoverable: true,
					...(undone?.match !== null && undone?.match !== undefined ? { match: undone.match } : {}),
				}),
			);
		}

		if (classification.actionClass === "system_modify") {
			const input: DeferredAsk = {
				ruleId: "system-modify-confirm",
				reasonCode: resort?.contained === true ? "contained:system-modify-confirm" : "system-modify-confirm",
				reasons: [
					...classification.reasons,
					posture === "confirmed"
						? "system-level change confirmed by operator"
						: posture === "yolo"
							? "system-level change admitted by yolo"
							: resort?.contained === true
								? CONTAINED_REASON
								: "at the default autonomy level every change outside the workspace needs your approval",
				],
				policySource: "builtin-classifier",
			};
			return settle(
				posture === "confirmed" || posture === "yolo" || resort?.contained === true
					? allowDecision(base, input)
					: gateDecision("ask", base, input),
			);
		}

		// A verify call that resolves to no argv lists the checks or names the
		// ids it accepts and runs nothing. Scanning it as `npm run <check>` made
		// an unknown id a permission ask, which a non-interactive worker turns
		// into a terminal denial instead of reading the id list it would get.
		if ((call.tool === ToolNames.Bash || verifyArgv !== null) && classification.actionClass === "execute") {
			const bash = evaluateBashPolicy(
				verifyArgv ?? command ?? "",
				callCwd,
				cwd,
				posture,
				projectPolicy,
				{
					exemptRoots: readExemptRoots,
					memo: walkMemo,
					readable: (target) =>
						evaluatePathPolicy(paths.zeroAccessPolicy, "read", target, callCwd, walkMemo).kind === "allow",
					walkBudget: { remaining: RG_WALK_BUDGET },
					notes: [],
				},
				resort?.contained === true,
				workerSandboxContained && call.projection !== "mcp-server",
			);
			// A typed verifier still runs through the same command safety scan.
			// Unrecognized checks are left to the autonomy mapping: default asks,
			// while yolo admits them headlessly.
			if (bash.kind === "block") return gateDecision("block", base, bash);
			const scanned =
				call.projection === "mcp-server"
					? mcpExecutePolicy(bash)
					: workerContainedUnrecognized(bash, call, classification, command, posture);
			if (scanned.kind === "ask") return settle(gateDecision("ask", base, scanned));
			return settle(allowDecision(base, scanned));
		}

		const allowInput: DeferredAsk = {
			reasonCode: "allowed",
			reasons: classification.reasons,
			policySource: hit?.source ?? "none",
		};
		if (hit?.match.ruleId !== undefined) allowInput.ruleId = hit.match.ruleId;
		if (hit?.match !== undefined) allowInput.match = hit.match;
		// Catalog argv already went through canonical command recognition above.
		// Package scripts and the frontend validator retain their fixed typed surface.
		if (classification.actionClass === "execute") allowInput.execRecognition = "recognized";
		// Search scope: the zero-access list above is the only path rail a
		// read-class tool meets, so a path through a link or a plain `..` used
		// to be read, listed, and searched at every level. The net still passes
		// it; the flag lets the autonomy mapping ask in default mode. The
		// operator's own default reads anywhere a secret is not.
		if (isReadScopeTool(call.tool) && posture !== "confirmed" && resort === undefined) {
			const escaped = readScopeEscape(pathArg(call.args) ?? ".", callCwd, cwd, readExemptRoots, walkMemo);
			if (escaped !== null) {
				allowInput.readScope = "outside-workspace";
				allowInput.reasons = [...allowInput.reasons, `read-path-outside-workspace: ${escaped}`];
			}
		}
		// Outside the operator's own scopes the net only marks a typed write to
		// a git control path; admission asks the main agent when a worker at
		// default made it. A yolo posture admits it unread.
		if (resort === undefined && posture !== "yolo") {
			const gitControl = gitControls.hit(call, candidates);
			if (gitControl !== null) allowInput.gitControl = gitControl;
		}
		return settle(allowDecision(base, allowInput));
	};

	return {
		evaluateCall,
		yoloHeldDecision: createYoloHeldDecision(projectPolicy, projectRoots, ownedResourceBlock),
	};
}

interface ProjectLookupRoots {
	settings: string[];
	config: string[];
	catalog: string[];
}

function projectLookupRoots(cwd: string): ProjectLookupRoots {
	const dirs = projectLookupDirs(cwd);
	return {
		settings: dirs.flatMap((root) => [
			path.join(root, ".pancode", "settings.yaml"),
			path.join(root, ".pancode", "settings.local.yaml"),
		]),
		config: dirs.flatMap((root) => [
			path.join(root, ".pancode", "mcp.yaml"),
			path.join(root, ".pancode", "hooks.yaml"),
			path.join(root, ".pancode", "hooks.local.yaml"),
		]),
		catalog: dirs.flatMap((root) => [
			path.join(root, ".pancode", "verifiers.yaml"),
			path.join(root, ".pancode", "playbooks", "commands.yaml"),
		]),
	};
}

function invalidProjectPolicyInput(projectPolicy: LoadedProjectSafetyPolicy): DeferredAsk {
	const blockInput: DeferredAsk = {
		ruleId: "project-policy-invalid",
		reasonCode: "project-policy-invalid",
		reasons: [`project safety policy is invalid and execution fails closed: ${projectPolicy.errors.join("; ")}`],
		policySource: "project-policy-invalid",
	};
	if (projectPolicy.hash !== null) blockInput.policyHash = projectPolicy.hash;
	if (projectPolicy.path !== null) blockInput.projectPolicyPath = projectPolicy.path;
	return blockInput;
}

function confirmDecision(base: DecisionBase, input: DeferredAsk, posture: string | undefined): SafetyPolicyDecision {
	return posture === CONFIRMED_POSTURE ? allowDecision(base, input) : gateDecision("ask", base, input);
}

function projectSettingsConfirmInput(
	roots: ProjectLookupRoots,
	candidates: ReadonlyArray<MutationCandidate>,
): DeferredAsk | null {
	const settings = candidatesReachAny(roots.settings, candidates);
	if (!settings && !candidatesReachAny(roots.config, candidates)) return null;
	return {
		ruleId: PROJECT_SETTINGS_CONFIRM_RULE_ID,
		reasonCode: PROJECT_SETTINGS_CONFIRM_RULE_ID,
		reasons: [
			settings
				? `Project settings under .pancode/ hold persistent fleet routing and are operator-owned; changing them requires operator approval. ${ROUTING_PIN_HINT}`
				: "Project PanCode configuration under .pancode/ (mcp.yaml, hooks.yaml) is operator-owned; changing it requires operator approval.",
		],
		policySource: "builtin-classifier",
	};
}

function hubConfirmInput(posture: string | undefined, command: string): DeferredAsk {
	const packageCode = invokesExtensionPackageCode(command);
	const projectInstall =
		!packageCode &&
		/(?:^|\s)(?:install|update|import)(?:\s|$)/u.test(command) &&
		/(?:^|\s)(?:--project|--scope(?:=|\s+)project)(?:\s|$)/u.test(command);
	return {
		ruleId: HUB_CONFIRM_RULE_ID,
		reasonCode: HUB_CONFIRM_RULE_ID,
		reasons: [
			posture === CONFIRMED_POSTURE
				? packageCode
					? "Extension package code run confirmed by operator"
					: "Hub change confirmed by operator"
				: packageCode
					? "Running extension package code (test/validate) requires one-shot operator confirmation"
					: "Hub changes require one-shot operator confirmation",
			...(projectInstall ? ["Project-scope installs wait for /trust before they load."] : []),
		],
		policySource: "builtin-classifier",
	};
}

function hubChainedBlockInput(): DeferredAsk {
	return {
		ruleId: HUB_CONFIRM_RULE_ID,
		reasonCode: HUB_CONFIRM_RULE_ID,
		reasons: [
			"Hub confirmation requires a single command with no ;, &&, ||, pipe, or substitution; run each hub action alone in its own bash call (run any --dry-run preview first, then the hub change by itself).",
		],
		policySource: "builtin-classifier",
	};
}

/**
 * Yolo-held rails rechecked when `evaluateCall` returned a non-held block or
 * ask (such as damage-control, `dist/` read-only, or `startup-path-confirm`),
 * so chaining a non-held hit ahead of a settings, hub, resource, or catalog
 * mutation cannot slip through unconfined yolo.
 */
function createYoloHeldDecision(
	projectPolicy: LoadedProjectSafetyPolicy,
	projectRoots: ProjectLookupRoots,
	ownedResourceBlock: ReturnType<typeof createEngineAuthority>["ownedResourceBlock"],
) {
	return (
		call: ClassifierCall,
		callCwd: string,
		command: string | null,
		base: DecisionBase,
		normal: SafetyPolicyDecision,
		posture: string | undefined,
		operatorBlock: () => DeferredAsk | null,
	): SafetyPolicyDecision | null => {
		if (!projectPolicy.valid && EXECUTION_TOOLS.has(call.tool)) {
			return gateDecision("block", base, invalidProjectPolicyInput(projectPolicy));
		}
		const walkMemo = createPathWalkMemo();
		const targets = pathPolicyTargets(command === null ? call : { tool: ToolNames.Bash, args: { command } }, callCwd);
		const candidates = mutationCandidates(targets, callCwd, command, walkMemo);
		const owned = ownedResourceBlock(command, candidates, walkMemo);
		if (owned !== null) return gateDecision("block", base, { ruleId: owned.reasonCode, ...owned });
		if (candidatesReachAny(projectRoots.catalog, candidates)) {
			if (normal.kind === "block" && normal.reasonCode === "path-policy:readOnlyPaths") return normal;
			return gateDecision("block", base, {
				ruleId: "path-policy:readOnlyPaths",
				reasonCode: "path-policy:readOnlyPaths",
				reasons: ["operator-authored command catalogs under .pancode/ are read-only and cannot be mutated by tools"],
				policySource: "damage-control:base",
			});
		}
		const operator = operatorBlock();
		if (operator !== null) return gateDecision("block", base, operator);
		const projectMutation = projectSettingsConfirmInput(projectRoots, candidates);
		if (projectMutation !== null) return confirmDecision(base, projectMutation, posture);
		if (command !== null && invokesPancodeSkillMutation(command)) {
			if (hasChainedHubOperators(command)) return gateDecision("block", base, hubChainedBlockInput());
			return confirmDecision(base, hubConfirmInput(posture, command), posture);
		}
		return null;
	};
}

/** Rule id of an execute-class MCP tool call, whose admission the autonomy level decides. */
const MCP_EXECUTE_RULE_ID = "mcp-execute";

/**
 * An execute-class MCP tool call through its launch vector's shell scan. The
 * scan's rails still block or ask, but no recognition of the launch command,
 * by the allowlist or an approved project policy, says anything about the
 * tool call, so an allowed call is never recognized and carries the MCP trust
 * rule rather than a bash or project rule.
 */
function mcpExecutePolicy<T extends Pick<SafetyPolicyDecision, "kind">>(bash: T): T {
	if (bash.kind !== "allow") return bash;
	return {
		...bash,
		ruleId: MCP_EXECUTE_RULE_ID,
		reasonCode: MCP_EXECUTE_RULE_ID,
		reasons: [
			"an execute-class MCP tool call runs on its trusted server's own process, outside the main-session sandbox; the autonomy level decides admission",
		],
		policySource: "mcp-trust",
		execRecognition: "unrecognized",
	};
}

const DELETE_TARGET_RULE_ID = "delete-outside-workspace";
const DELETE_TARGET_RULE_DESCRIPTION =
	"deletes a path outside the workspace, the workspace root or its .git, or a path named only at run time, through rm, rmdir, unlink or find however quoted or wrapped";
