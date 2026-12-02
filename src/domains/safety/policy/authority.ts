// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import path from "node:path";
import { canonicalizeExistingPath, createPathWalkMemo } from "../../../core/path-canonical.js";
import { ToolNames } from "../../../core/tool-names.js";
import { pancodeConfigDir } from "../../../core/xdg.js";
import type { ClassifierCall } from "../action-classifier.js";
import { extractCommandCdScopedTargets } from "../command-path-walks.js";
import { exceedsGitShellNestingDepth } from "../git-command-normalization.js";
import type { CompiledPathPolicy } from "../path-policy.js";
import { evaluatePathPolicy } from "../path-policy.js";
import { bashZeroAccessReason, evaluateBashZeroAccessRead, evaluateProjectPathPolicy } from "../policy-bash-paths.js";
import { invokesTrustMutation } from "../policy-damage-scans.js";
import type { DeferredAsk, SafetyPolicySource } from "../policy-engine.js";
import type { LoadedProjectSafetyPolicy } from "../project-policy.js";
import type { SettingsHomeScope } from "../settings-authority.js";
import {
	invokesSettingsMutation,
	SETTINGS_AUTHORITY_REASON,
	SETTINGS_AUTHORITY_RULE_ID,
} from "../settings-authority.js";
import type { activePancodeSkillRoots, mutationCandidates } from "../skill-authority.js";
import { candidatesReachAny, foreignDevRootReason, skillMutationReason } from "../skill-authority.js";
import { invokesPancodeSkillMutation } from "../skill-mutation-commands.js";
import { workspaceTrustDirectory } from "../workspace-trust.js";
import type { EnginePathPolicies } from "./paths.js";

/** A hard block from the authority and protected-path rails. */
export interface AuthorityBlock {
	reasonCode: string;
	reasons: string[];
	policySource: SafetyPolicySource;
}

export function createEngineAuthority(
	skillRoots: ReturnType<typeof activePancodeSkillRoots>,
	projectPolicy: LoadedProjectSafetyPolicy,
	paths: EnginePathPolicies,
) {
	// User mcp.yaml, hooks.yaml and PANCODE.md share the config root with settings.yaml;
	// pre-computing their lexical and canonical paths once keeps per-call fs ops flat.
	const configDir = pancodeConfigDir();
	const userConfigFiles = [...new Set([configDir, canonicalizeExistingPath(configDir)])].flatMap((dir) => [
		path.join(dir, "mcp.yaml"),
		path.join(dir, "hooks.yaml"),
		path.join(dir, "PANCODE.md"),
	]);
	const ownedResourceBlock = (
		command: string | null,
		candidates: ReturnType<typeof mutationCandidates>,
		walkMemo: ReturnType<typeof createPathWalkMemo>,
	): AuthorityBlock | null => {
		const skillReason =
			command !== null && invokesPancodeSkillMutation(command, true)
				? "resource installation and lifecycle changes require the operator CLI or an explicit operator install choice; draft outside installed resource roots"
				: skillMutationReason(skillRoots, candidates, walkMemo);
		if (skillReason !== null) {
			return { reasonCode: "skill-authority", reasons: [skillReason], policySource: "builtin-classifier" };
		}
		const devRootReason = foreignDevRootReason(candidates, walkMemo);
		if (devRootReason !== null) {
			return { reasonCode: "dev-root-owned", reasons: [devRootReason], policySource: "builtin-classifier" };
		}
		return null;
	};
	/**
	 * The trust, settings, skill, dev-root, protected-path and zero-access rails,
	 * in the order a top-level call meets them.
	 */
	const authorityBlock = (
		call: ClassifierCall,
		callCwd: string,
		command: string | null,
		candidates: ReturnType<typeof mutationCandidates>,
		walkMemo: ReturnType<typeof createPathWalkMemo>,
		deletes: CompiledPathPolicy,
		homes: SettingsHomeScope | null,
	): AuthorityBlock | null => {
		if (command !== null && exceedsGitShellNestingDepth(command)) {
			return {
				reasonCode: "nested-shell-depth",
				reasons: [
					"nested sh/bash -c scripts or git !shell aliases exceed the maximum inspection depth of 3; run the inner command directly",
				],
				policySource: "builtin-classifier",
			};
		}
		if (command !== null && invokesTrustMutation(command)) {
			return {
				reasonCode: "trust-authority",
				reasons: [
					"workspace trust grants are operator-only and cannot run through tools or approval cards; end your turn and tell the operator to run /trust (for project settings, safety, hooks, plugins or extensions) or /mcp trust <id> [class] (for MCP servers) in this session",
				],
				policySource: "builtin-classifier",
			};
		}
		if (command !== null && invokesSettingsMutation(command, homes)) {
			return {
				reasonCode: SETTINGS_AUTHORITY_RULE_ID,
				reasons: [SETTINGS_AUTHORITY_REASON],
				policySource: "builtin-classifier",
			};
		}
		if (
			skillMutationReason(
				[path.join(pancodeConfigDir(), "settings.yaml"), workspaceTrustDirectory()],
				candidates,
				walkMemo,
			) !== null ||
			candidatesReachAny(userConfigFiles, candidates)
		) {
			return {
				reasonCode: "path-policy:readOnlyPaths",
				reasons: [
					"PanCode settings, MCP, hooks and workspace trust records are operator-owned and cannot be mutated by tools",
				],
				policySource: "builtin-classifier",
			};
		}
		const ownedResource = ownedResourceBlock(command, candidates, walkMemo);
		if (ownedResource !== null) return ownedResource;
		// The path policy runs regardless of project policy validity. When
		// `.pancode/safety.yaml` is invalid, the loader has already dropped every
		// project-authored path entry and forced `disableDefaultPathPolicy`
		// off, so the compiled policy here carries exactly the built-in
		// defaults. Evaluating it unconditionally keeps default credential
		// protection (`.env`, `~/.ssh/`, `credentials.yaml`, ...) active on a
		// broken config, which is the fail-closed intent; project-authored
		// additions and exemptions stay gated on validity inside the loader.
		const pathBlock = evaluateProjectPathPolicy(paths.pathPolicy, deletes, call, callCwd, walkMemo);
		if (pathBlock !== null) {
			// Only an entry the project authored is the project's policy; the rest is PanCode's built-in protection.
			const authored =
				evaluateProjectPathPolicy(paths.operatorPolicy(), paths.operatorPolicy(), call, callCwd, walkMemo) !== null;
			return {
				reasonCode: pathBlock.reasonCode,
				reasons: [pathBlock.reason],
				policySource: authored ? "project-policy" : "damage-control:base",
			};
		}
		// A shell target after a literal cd is also judged from the directory
		// that cd leaves the shell in, so `cd .pancode && echo x > safety.yaml`
		// meets the same rail as `echo x > .pancode/safety.yaml`.
		if (call.tool === ToolNames.Bash && command !== null) {
			for (const target of extractCommandCdScopedTargets(command)) {
				const decision = evaluatePathPolicy(
					target.operation === "delete" ? deletes : paths.pathPolicy,
					target.operation,
					target.path,
					callCwd,
					walkMemo,
				);
				if (decision.kind === "block") {
					return { reasonCode: decision.reasonCode, reasons: [decision.reason], policySource: "project-policy" };
				}
			}
		}
		// Bash reads of zero-access paths. pathPolicyTargets extracts only
		// write/delete targets from bash, so `cat .env` used to run and its
		// output persisted into the transcript and evidence previews. Any
		// path-like argument token matching a zero-access entry blocks the
		// command; the one carve-out is the exit-code-only presence check
		// (`grep -q`/`grep -sq` with a ^NAME= pattern), which is the safe
		// protocol the credentials skill teaches.
		if (command !== null) {
			const secretRead = evaluateBashZeroAccessRead(paths.zeroAccessPolicy, command, callCwd);
			if (secretRead !== null) {
				// Only an entry the project authored is the project's policy; the rest is PanCode's built-in protection.
				const authored = evaluateBashZeroAccessRead(paths.operatorZeroAccessPolicy(), command, callCwd) !== null;
				return {
					reasonCode: "secret_path_bash",
					reasons: [
						`${bashZeroAccessReason(secretRead)}. Check presence with exit codes only (grep -sq "^NAME=" <file>); have the user supply values through their own terminal (read -s), never through chat or command output.`,
					],
					policySource: authored ? "project-policy" : "damage-control:base",
				};
			}
		}
		return null;
	};
	/** An operator-authored path rule this call breaks, judged without the built-in defaults (#407). */
	const operatorRuleBlock = (call: ClassifierCall, callCwd: string, command: string | null): DeferredAsk | null => {
		const policy = paths.operatorPolicy();
		if (policy.entries.length === 0) return null;
		const provenance = {
			policySource: "project-policy" as const,
			...(projectPolicy.hash !== null ? { policyHash: projectPolicy.hash } : {}),
			...(projectPolicy.path !== null ? { projectPolicyPath: projectPolicy.path } : {}),
		};
		const held = "an operator-authored rule in .pancode/safety.yaml holds at yolo";
		const judged = command !== null && call.tool !== ToolNames.Bash ? { tool: ToolNames.Bash, args: { command } } : call;
		const pathBlock = evaluateProjectPathPolicy(policy, policy, judged, callCwd, createPathWalkMemo());
		if (pathBlock !== null) {
			return {
				ruleId: pathBlock.reasonCode,
				reasonCode: `operator-rule:${pathBlock.reasonCode}`,
				reasons: [pathBlock.reason, held],
				...provenance,
			};
		}
		if (command === null) return null;
		const secretRead = evaluateBashZeroAccessRead(paths.operatorZeroAccessPolicy(), command, callCwd);
		if (secretRead === null) return null;
		return {
			ruleId: "secret_path_bash",
			reasonCode: "operator-rule:secret_path_bash",
			reasons: [bashZeroAccessReason(secretRead), held],
			...provenance,
		};
	};
	return { authorityBlock, ownedResourceBlock, operatorRuleBlock };
}
