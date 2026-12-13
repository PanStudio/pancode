// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { GIT_GLOBAL_VALUE_OPTIONS } from "../../core/internal-git.js";
import { ToolNames } from "../../core/tool-names.js";
import type { ActionClass, ClassifierCall } from "../safety/action-classifier.js";
import { extractCommandPathWalks } from "../safety/command-path-walks.js";
import type { SafetyDecision } from "../safety/contract.js";
import { gitCommandArgv, normalizedGitCommands } from "../safety/git-command-normalization.js";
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
 * The same family read from the command itself, so a project policy or a
 * confirmed rail that admitted the call under another rule id still snapshots.
 * Deliberately wider than the rules: any checkout or restore with a pathspec
 * overwrites worktree files, and a snapshot that turns out unneeded is reused.
 */
const GIT_DISCARD_COMMANDS: ReadonlyArray<RegExp> = [
	/^git checkout\b.*\s(?:--\s|\.|:\/|-f\b|--force\b)/u,
	/^git switch\b.*\s(?:-f\b|--force\b|--discard-changes\b)/u,
	/^git restore\b/u,
	/^git clean\b/u,
	/^git reset\b.*\s--(?:hard|merge|keep)\b/u,
	/^git stash\s+(?:drop|clear|pop)\b/u,
];

const SHELL_PREFIX_WORDS: ReadonlySet<string> = new Set([
	"if",
	"then",
	"elif",
	"else",
	"do",
	"while",
	"until",
	"!",
	"{",
]);

const MAX_SWITCH_NESTING_DEPTH = 3;

/**
 * Quote-aware shell segmenter for `git switch` discard detection until
 * `normalizedGitCommands` in the safety domain includes `switch`.
 */
function shellSegments(command: string): string[][] {
	const segments: string[][] = [];
	let current: string[] = [];
	let word = "";
	let hasWord = false;
	let quote: "'" | '"' | null = null;
	const pushWord = (): void => {
		if (!hasWord) return;
		current.push(word);
		word = "";
		hasWord = false;
	};
	const pushSegment = (): void => {
		pushWord();
		while (current.length > 0 && SHELL_PREFIX_WORDS.has(current[0] ?? "")) current.shift();
		if (current.length > 0) {
			segments.push(current);
			current = [];
		}
	};
	for (let i = 0; i < command.length; i++) {
		const ch = command[i] ?? "";
		if (quote === "'") {
			if (ch === "'") quote = null;
			else word += ch;
			continue;
		}
		if (quote === '"') {
			if (ch === "\\" && i + 1 < command.length) {
				const next = command[++i] ?? "";
				if (next !== "\n") word += next;
			} else if (ch === '"') {
				quote = null;
			} else {
				word += ch;
			}
			continue;
		}
		if (ch === "\\" && i + 1 < command.length) {
			const next = command[++i] ?? "";
			if (next === "\n") continue;
			hasWord = true;
			word += next;
		} else if (ch === "'" || ch === '"') {
			hasWord = true;
			quote = ch;
		} else if (ch === "\n" || ch === ";" || ch === "&" || ch === "|" || ch === "(" || ch === ")") {
			pushSegment();
			if ((ch === "&" || ch === "|") && command[i + 1] === ch) i++;
		} else if (/\s/u.test(ch)) {
			pushWord();
		} else {
			hasWord = true;
			word += ch;
		}
	}
	pushSegment();
	return segments;
}

function nestedShellScript(segment: ReadonlyArray<string>): string | null {
	const executable = (segment[0] ?? "").split(/[\\/]/u).pop()?.toLowerCase() ?? "";
	if (!/^(?:sh|bash|zsh|dash|ksh|ash)(?:\.exe)?$/u.test(executable)) return null;
	for (let i = 1; i < segment.length; i++) {
		const token = segment[i] ?? "";
		if (token === "--") return null;
		if (!token.startsWith("-") || token === "-") return null;
		if (token === "-c" || (token.startsWith("-") && !token.startsWith("--") && token.slice(1).includes("c"))) {
			return segment[i + 1] ?? null;
		}
		if (token === "-o" || token === "+o") i++;
	}
	return null;
}

function gitSwitchDiscards(command: string, depth = 0): boolean {
	for (const segment of shellSegments(command)) {
		if (depth < MAX_SWITCH_NESTING_DEPTH) {
			const nested = nestedShellScript(segment);
			if (nested !== null && gitSwitchDiscards(nested, depth + 1)) return true;
		}
		const parsed = gitCommandArgv(segment);
		if (parsed === null) continue;
		const argv = parsed.argv;
		const aliases = new Map<string, string>();
		let index = 0;
		while (index < argv.length) {
			const token = argv[index] ?? "";
			if (!token.startsWith("-")) break;
			if (token === "-c" && index + 1 < argv.length) {
				const setting = argv[index + 1] ?? "";
				const eq = setting.indexOf("=");
				if (eq > 6 && setting.slice(0, 6).toLowerCase() === "alias.") {
					aliases.set(setting.slice(6, eq).toLowerCase(), setting.slice(eq + 1));
				}
			}
			index += GIT_GLOBAL_VALUE_OPTIONS.has(token) ? 2 : 1;
		}
		let subWords = argv.slice(index);
		const sub = (subWords[0] ?? "").toLowerCase();
		const aliasTarget = aliases.get(sub);
		if (aliasTarget !== undefined) {
			const trimmed = aliasTarget.trim();
			if (trimmed.startsWith("!")) {
				if (depth < MAX_SWITCH_NESTING_DEPTH && gitSwitchDiscards(trimmed.slice(1), depth + 1)) return true;
				continue;
			}
			const expanded = shellSegments(trimmed)[0] ?? [];
			subWords = [...expanded, ...subWords.slice(1)];
		}
		if (subWords[0] !== "switch") continue;
		for (let i = 1; i < subWords.length; i++) {
			const token = subWords[i] ?? "";
			if (token === "--") break;
			if (!token.startsWith("-") || token === "-") continue;
			if (token.startsWith("--")) {
				if (token === "--force" || (token.length >= 4 && "--discard-changes".startsWith(token))) return true;
				if (token === "--create" || token === "--force-create" || token === "--orphan" || token === "--conflict") i++;
				continue;
			}
			for (let j = 1; j < token.length; j++) {
				const flag = token[j];
				if (flag === "f") return true;
				if (flag === "c" || flag === "C") {
					if (j === token.length - 1) i++;
					break;
				}
			}
		}
	}
	return false;
}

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

function gitDiscards(decision: SafetyDecision, command: string | null): boolean {
	const ruleIds = [
		decision.policy?.ruleId,
		decision.policy?.match?.ruleId,
		decision.kind === "allow" ? undefined : decision.match?.ruleId,
	];
	if (ruleIds.some((id) => id !== undefined && GIT_DISCARD_RULE_IDS.has(id))) return true;
	if (command === null) return false;
	return (
		normalizedGitCommands(command).some((candidate) => GIT_DISCARD_COMMANDS.some((re) => re.test(candidate))) ||
		gitSwitchDiscards(command)
	);
}

/**
 * Local branches a `git branch` delete names (`-d`, `-D`, `--delete`, alone or
 * in a flag cluster), or null when no segment deletes a branch. A deleted
 * branch takes its reflog with it, so nothing but a pin keeps its commits. A
 * remote-tracking delete (`-r`) is still a ref delete but pins nothing: the
 * next fetch brings those refs back.
 */
function deletedBranches(candidates: ReadonlyArray<string>): string[] | null {
	let found: string[] | null = null;
	for (const candidate of candidates) {
		const words = candidate.split(/\s+/u);
		if (words[1] !== "branch") continue;
		let deletes = false;
		let remote = false;
		let operands = false;
		const names: string[] = [];
		for (const word of words.slice(2)) {
			if (operands || !word.startsWith("-") || word === "-") {
				names.push(word);
			} else if (word === "--") {
				operands = true;
			} else if (word.startsWith("--")) {
				// Git takes any unique prefix: `--d` is already --delete, while `--r`
				// and `--re` could still be --recurse-submodules.
				const option = word.split("=")[0] ?? word;
				if (option.length >= 3 && "--delete".startsWith(option)) deletes = true;
				if (option.length >= 5 && "--remotes".startsWith(option)) remote = true;
			} else {
				if (/[dD]/u.test(word)) deletes = true;
				if (word.includes("r")) remote = true;
			}
		}
		if (deletes) found = [...(found ?? []), ...(remote ? [] : names)];
	}
	return found;
}

/** Rules whose command loses stash entries, read when a policy matched the call under its rule id. */
const STASH_LOSS_RULE_IDS: ReadonlySet<string> = new Set(["git-stash-drop", "git-stash-clear"]);

/**
 * A reset whose first operand is not HEAD moves the branch tip. A path
 * operand reads as a commit here; the only cost of that is a pin.
 */
function movesBranchTip(candidate: string): boolean {
	const words = candidate.split(/\s+/u);
	if (words[1] !== "reset") return false;
	for (const word of words.slice(2)) {
		if (word === "--") return false;
		if (word.startsWith("-")) continue;
		return word !== "HEAD" && word !== "@";
	}
	return false;
}

function deletes(command: string): boolean {
	return extractCommandPathWalks(command).some((walk) => walk.some((event) => event.kind === "delete"));
}

export function workspaceSnapshotTrigger(effect: ClassifierCall, decision: SafetyDecision): WorkspaceSnapshotTrigger {
	if (
		effect.tool === ToolNames.Dispatch &&
		(typeof effect.args?.land === "string" || effect.args?.apply_winner !== undefined)
	) {
		return { kind: "always", reason: "land", refs: { head: true, stash: false, branches: [] } };
	}
	const actionClass = decision.classification.actionClass;
	if (!MUTATING_CLASSES.has(actionClass) || OUTSIDE_WORKSPACE_TOOLS.has(effect.tool)) return { kind: "none" };
	const command =
		effect.tool === ToolNames.Bash && typeof effect.args?.command === "string" ? effect.args.command : null;
	const candidates = command === null ? [] : normalizedGitCommands(command);
	const deleted = deletedBranches(candidates);
	const stash =
		candidates.some((candidate) => /^git stash\s+(?:drop|clear|pop)\b/u.test(candidate)) ||
		[decision.policy?.ruleId, decision.policy?.match?.ruleId].some(
			(id) => id !== undefined && STASH_LOSS_RULE_IDS.has(id),
		);
	const head = candidates.some(movesBranchTip);
	const refs = deleted !== null || stash || head ? { refs: { head, stash, branches: deleted ?? [] } } : {};
	if (gitDiscards(decision, command)) return { kind: "always", reason: "git-discard", ...refs };
	if (deleted !== null) return { kind: "always", reason: "git-ref-delete", ...refs };
	if (head) return { kind: "always", reason: "git-ref-move", ...refs };
	if (actionClass === "destructive" || actionClass === "git_destructive")
		return { kind: "always", reason: "destructive" };
	if (command !== null && deletes(command)) return { kind: "always", reason: "delete" };
	if (recognizedReadOnly(decision)) return { kind: "none" };
	return { kind: "turn" };
}
