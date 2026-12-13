// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { homedir } from "node:os";
import path from "node:path";
import { expandHome } from "../../core/expand-home.js";
import { isSameOrDescendant } from "../../core/path-containment.js";
import { scanShellLike, shellCommandArguments, splitSegments } from "../../core/shell-scan.js";
import { ToolNames } from "../../core/tool-names.js";
import {
	extractCommandCdScopedTargets,
	extractCommandDeleteTargets,
	extractCommandWriteTargets,
} from "./command-path-walks.js";
import type { SafetyDecision } from "./contract.js";
import { INNER_SHELL_MAX_DEPTH, segmentShellScript } from "./shell-segments.js";

/** Rule id of the ask for a call the operator's default would contain that sets `unsandboxed: true`. */
export const SANDBOX_ESCAPE_RULE_ID = "sandbox-escape";

export const SANDBOX_ESCAPE_REASON =
	"unsandboxed: true leaves the main-session sandbox, so the command runs as the operator with the operator's credentials and files; it runs only when the operator approves it on this card or chose a session option that covers it";

const SANDBOX_ESCAPE_LONG_RUNNING_WARNING =
	"A process started outside the sandbox runs in the host network and PID namespace: later sandboxed commands cannot reach its loopback port or see or stop its PID (each probe or stop needs its own escape).";

// Backgrounded shell operators (single `&` not part of `&&`, `>&`, `&>`, `|&`, or a URL query) or common long-running server/daemon invocations.
const LONG_RUNNING_COMMAND_RE =
	/(?:^|[;\n|])\s*(?:nohup|setsid)\b|\bdisown\b|(?<![&>|])&(?!&|>)(?=\s|$|;|\)|#)|--foreground\b|--watch\b|\bpancode\s+(?:gui|acp)\b|\b(?:uvicorn|gunicorn|vite)\b|\bnext\s+dev\b|\bhttp\.server\b|\bmanage\.py\s+runserver\b/u;

function hasLongRunningCommand(command: string, depth = 0): boolean {
	const unquoted = command.replace(/'[^']*'|"(?:\\.|[^"\\])*"/gu, "");
	if (unquoted.length > 0 && LONG_RUNNING_COMMAND_RE.test(unquoted)) return true;
	if (depth >= INNER_SHELL_MAX_DEPTH) return false;
	for (const segment of splitSegments(scanShellLike(command))) {
		const script = segmentShellScript(shellCommandArguments(segment));
		if (typeof script === "string" && hasLongRunningCommand(script, depth + 1)) return true;
	}
	return false;
}

/**
 * Warning for a sandbox-escape card that starts a backgrounded or long-running
 * process: later sandboxed commands run in isolated network/PID namespaces and
 * cannot reach its loopback port or see/stop its PID.
 */
export function sandboxEscapeLongRunningWarning(
	call: { tool: string; args?: Readonly<Record<string, unknown>> },
	decision: SafetyDecision,
): string | null {
	if (!asksToLeaveSandbox(decision)) return null;
	if (call.tool === ToolNames.Terminal) {
		if (call.args?.action !== "open" || call.args?.kind !== "command") return null;
		const command = typeof call.args.command === "string" ? call.args.command : "";
		return command.length > 0 && hasLongRunningCommand(command) ? SANDBOX_ESCAPE_LONG_RUNNING_WARNING : null;
	}
	if (call.tool !== ToolNames.Bash && call.tool !== ToolNames.RunScript) return null;
	if (call.args?.background === true) return SANDBOX_ESCAPE_LONG_RUNNING_WARNING;
	const command = typeof call.args?.command === "string" ? call.args.command : "";
	if (command.length > 0 && hasLongRunningCommand(command)) return SANDBOX_ESCAPE_LONG_RUNNING_WARNING;
	return null;
}

/**
 * True when the ask would run a command outside the main-session sandbox,
 * whether the escape is the rule that asked or a reason joined to another ask.
 */
export function asksToLeaveSandbox(decision: SafetyDecision): boolean {
	const policy = decision.policy;
	if (policy === undefined) return false;
	return policy.ruleId === SANDBOX_ESCAPE_RULE_ID || policy.reasons.includes(SANDBOX_ESCAPE_REASON);
}

/** An answered ask_user question and the option labels the operator chose on it, as ask_user recorded them. */
export interface AskedApproval {
	readonly question: string;
	readonly chosen: ReadonlyArray<string>;
}

/**
 * Text that names leaving the sandbox: unsandboxed (the flag included), unconfined, or outside, out of,
 * without, leaving, escaping, exiting or bypassing the sandbox, unless not, never, no, without or don't
 * stands right before it. The bare word sandbox never counts: "Run it in the sandbox?" names staying in.
 */
const LEAVES_SANDBOX =
	/(?<!\b(?:not|never|no|without|don't|do not)\s+)(?:\bunsandboxed\b|\bunconfined\b|\b(?:outside|out of|without|leav(?:e|es|ing)|escap(?:e|es|ing)|exit(?:s|ing)?|bypass(?:es|ing)?)\s+(?:of\s+)?(?:the\s+|its\s+|this\s+|a\s+)?sandbox\b)/iu;

/**
 * True when `text` names leaving the sandbox (unsandboxed, unconfined, outside the sandbox, ...), unless a
 * negation stands right before it; the bare word sandbox does not count.
 */
export function namesLeavingSandbox(text: string): boolean {
	return LEAVES_SANDBOX.test(text);
}

/**
 * The one reading of an affirmative option: its label starts with yes, allow, approve or run it, as a
 * whole word, and is not a "yes, but" counter-offer or a label that speaks of the sandbox without
 * naming leaving it ("Yes, in the sandbox").
 */
function affirmativeOption(label: string): boolean {
	const text = label.trim();
	if (!/^(?:yes|allow|approve|run it)\b/iu.test(text)) return false;
	if (/^yes\b[\s,;:.!-]*but\b/iu.test(text)) return false;
	return !/sandbox/iu.test(text) || LEAVES_SANDBOX.test(text);
}

/**
 * True when every option the operator chose on an answered ask_user round is affirmative: the round approves
 * what its question asks. The question and labels stay the agent's text; this reads only the operator's choice.
 */
export function askApproves(asked: AskedApproval): boolean {
	return asked.chosen.length > 0 && asked.chosen.every(affirmativeOption);
}

/**
 * The outside-workspace paths a shell call writes or deletes, or a write or
 * edit call changes, when the operator's own text names every one of them;
 * otherwise empty. A call whose targets cannot be read, or that touches nothing
 * outside the workspace, names nothing. It tells the judge the path is the operator's.
 */
export function operatorNamedOutsideTargets(
	call: { tool: string; args: Readonly<Record<string, unknown>> | undefined },
	messages: ReadonlyArray<string>,
	workspace: string = process.cwd(),
	home: string = homedir(),
): string[] {
	const spelled: string[] = [];
	let base = workspace;
	if (call.tool === ToolNames.Write || call.tool === ToolNames.Edit) {
		const target = call.args?.path;
		if (typeof target !== "string" || target.length === 0) return [];
		spelled.push(target);
	} else if (call.tool === ToolNames.Bash) {
		const command = call.args?.command;
		if (typeof command !== "string" || command.length === 0) return [];
		const cwdArg = call.args?.cwd;
		base = path.resolve(workspace, typeof cwdArg === "string" && cwdArg.length > 0 ? cwdArg : ".");
		spelled.push(
			...extractCommandWriteTargets(command),
			...extractCommandDeleteTargets(command),
			...extractCommandCdScopedTargets(command).map((target) => target.path),
		);
	} else {
		return [];
	}
	const outside = new Map<string, Set<string>>();
	for (const raw of spelled) {
		const resolved = path.resolve(base, expandHome(raw, home));
		if (isSameOrDescendant(resolved, workspace)) continue;
		const spellings = outside.get(resolved) ?? new Set([resolved]);
		if (raw.includes("/")) spellings.add(raw.replace(/\/+$/u, ""));
		if (isSameOrDescendant(resolved, home) && resolved !== home) spellings.add(`~/${path.relative(home, resolved)}`);
		outside.set(resolved, spellings);
	}
	if (outside.size === 0) return [];
	for (const spellings of outside.values()) {
		if (![...spellings].some((spelling) => messages.some((text) => namesPath(text, spelling)))) return [];
	}
	return [...outside.keys()];
}

/**
 * True when one of `messages` carries the absolute path `target` whole, as spelled or as `~/...` under the
 * home directory, not as a prefix or suffix of a longer path.
 */
export function messagesSpellPath(messages: ReadonlyArray<string>, target: string, home: string = homedir()): boolean {
	const spellings = [
		target,
		...(isSameOrDescendant(target, home) && target !== home ? [`~/${path.relative(home, target)}`] : []),
	];
	return spellings.some((spelling) => messages.some((text) => namesPath(text, spelling)));
}

/** True when `text` carries `spelling` as a whole path, not as a prefix or suffix of a longer one. */
function namesPath(text: string, spelling: string): boolean {
	const escaped = spelling.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
	return new RegExp(`(?<![\\w.~/-])${escaped}(?![\\w/-]|\\.[\\w])`, "u").test(text);
}
