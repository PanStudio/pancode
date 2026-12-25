// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { ToolNames } from "../../core/tool-names.js";
import type { ActionClass, ClassifierCall, GitEffects, SafetyDecision } from "../safety/index.js";
import { classifyBashGit, extractCommandPathWalks } from "../safety/index.js";
import type { RefsAtRisk } from "./pins.js";

/**
 * When an admitted call needs a workspace snapshot before its body runs. Pure:
 * it reads the call's effect (a trusted `safetyCall` projection when the tool
 * has one) and the admitted decision, never the workspace.
 *
 * `turn` means the call mutates and is covered by the turn's first snapshot;
 * `always` means a snapshot is taken right before this call whatever the turn
 * already holds, because the call can discard work that nothing else keeps.
 * `refs` names the refs the call destroys or moves, which that snapshot pins.
 */
export type WorkspaceSnapshotTrigger =
	| { kind: "none" }
	| { kind: "turn" }
	| {
			kind: "always";
			reason: "destructive" | "delete" | "git-discard" | "git-ref-delete" | "git-ref-move" | "land";
			refs?: RefsAtRisk;
	  };

const MUTATING_CLASSES: ReadonlySet<ActionClass> = new Set<ActionClass>([
	"write",
	"execute",
	"system_modify",
	"git_destructive",
	"destructive",
]);

/** Write-class tools whose effect never lands in the workspace. */
const OUTSIDE_WORKSPACE_TOOLS: ReadonlySet<string> = new Set<string>([ToolNames.WebFetch, ToolNames.ConfigurePancode]);

/** Damage-control rules (damage-control-rules.yaml) whose command throws away work in the worktree or a stash. */
const GIT_DISCARD_RULE_IDS: ReadonlySet<string> = new Set([
	"git-checkout-force",
	"git-checkout-dot",
	"git-checkout-discard-all",
	"git-restore-discard-all",
	"git-clean-force-directory",
	"git-reset-hard",
	"git-reset-hard-head",
	"git-stash-drop",
	"git-stash-clear",
]);

/**
 * Bash recognized as read-only by the policy engine: the read-only inspection
 * rules, the fixed read allowlist, and chains built only from them.
 */
const READ_ONLY_RULE_IDS: ReadonlySet<string> = new Set([
	"builtin:pwd",
	"builtin:git-status",
	"builtin:git-diff",
	"builtin:git-log",
	"builtin:git-inspect",
	"builtin:version-probe",
	"builtin:cd-workspace",
]);
const READ_ONLY_RULE_PREFIX = "builtin:read-only:";
const CHAIN_REASON_PREFIX = "every step of the command is recognized: ";

function readOnlyRule(ruleId: string): boolean {
	return READ_ONLY_RULE_IDS.has(ruleId) || ruleId.startsWith(READ_ONLY_RULE_PREFIX);
}

function recognizedReadOnly(decision: SafetyDecision): boolean {
	const policy = decision.policy;
	if (policy?.ruleId === undefined) return false;
	if (readOnlyRule(policy.ruleId)) return true;
	if (policy.ruleId !== "bash-recognized-chain") return false;
	const steps = policy.reasons.find((reason) => reason.startsWith(CHAIN_REASON_PREFIX));
	if (steps === undefined) return false;
	const ids = steps
		.slice(CHAIN_REASON_PREFIX.length)
		.split(",")
		.map((id) => id.trim());
	return ids.length > 0 && ids.every(readOnlyRule);
}

function gitDiscards(decision: SafetyDecision, effects: GitEffects | null): boolean {
	const ruleIds = [
		decision.policy?.ruleId,
		decision.policy?.match?.ruleId,
		decision.kind === "allow" ? undefined : decision.match?.ruleId,
	];
	if (ruleIds.some((id) => id !== undefined && GIT_DISCARD_RULE_IDS.has(id))) return true;
	return effects?.discards === true;
}

/** Rules whose command loses stash entries, read when a policy matched the call under its rule id. */
const STASH_LOSS_RULE_IDS: ReadonlySet<string> = new Set(["git-stash-drop", "git-stash-clear"]);

function deletes(command: string): boolean {
	return extractCommandPathWalks(command).some((walk) => walk.some((event) => event.kind === "delete"));
}

/** Whether a call of `tool` may need a snapshot, asked before its arguments are known. */
export function mayTakeSnapshot(tool: string, actionClass: ActionClass): boolean {
	return MUTATING_CLASSES.has(actionClass) && !OUTSIDE_WORKSPACE_TOOLS.has(tool);
}

export function workspaceSnapshotTrigger(effect: ClassifierCall, decision: SafetyDecision): WorkspaceSnapshotTrigger {
	if (
		effect.tool === ToolNames.Dispatch &&
		(typeof effect.args?.land === "string" || effect.args?.apply_winner !== undefined)
	) {
		return { kind: "always", reason: "land", refs: { head: true, stash: false, branches: [] } };
	}
	const actionClass = decision.classification.actionClass;
	if (!mayTakeSnapshot(effect.tool, actionClass)) return { kind: "none" };
	const command =
		effect.tool === ToolNames.Bash && typeof effect.args?.command === "string" ? effect.args.command : null;
	const effects = command === null ? null : (classifyBashGit(command)?.effects ?? null);
	const deleted = effects?.deletedBranches ?? null;
	const stash =
		effects?.losesStash === true ||
		[decision.policy?.ruleId, decision.policy?.match?.ruleId].some(
			(id) => id !== undefined && STASH_LOSS_RULE_IDS.has(id),
		);
	const head = effects?.movesHead === true;
	const refs = deleted !== null || stash || head ? { refs: { head, stash, branches: deleted ?? [] } } : {};
	if (gitDiscards(decision, effects)) return { kind: "always", reason: "git-discard", ...refs };
	if (deleted !== null) return { kind: "always", reason: "git-ref-delete", ...refs };
	if (head) return { kind: "always", reason: "git-ref-move", ...refs };
	if (actionClass === "destructive" || actionClass === "git_destructive")
		return { kind: "always", reason: "destructive" };
	if (command !== null && deletes(command)) return { kind: "always", reason: "delete" };
	if (recognizedReadOnly(decision)) return { kind: "none" };
	return { kind: "turn" };
}
