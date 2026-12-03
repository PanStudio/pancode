// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Shared per-response mutation hold (items 241, 249, 303, 342): once one mutating tool call fails in an assistant
 * response, later mutating calls in the same response are held instead of compounding damage. Reads, pure check
 * commands (item 303), structured refusals that changed nothing (`details.refusal.kind`, item 342), and hook blocks
 * do not arm or trigger the hold.
 *
 * Shared by the native agent loop (`./loop.ts`) and the Claude SDK worker runtime/bridge (`./claude/sdk-runtime.ts`,
 * `./claude/pancode-tool-bridge.ts`). Copilot SDK parks every declared tool back into `loop.ts`.
 */
import { isMcpResourceCapability, isMcpToolName, ToolNames } from "../core/tool-names.js";
import { effectiveToolCall } from "../core/tool-surface.js";
import { isRecord } from "../core/type-guards.js";
import { classify, STEER_CANCEL_REASON } from "../domains/safety/action-classifier.js";
import { isPureCheckCommand } from "../domains/safety/check-command-shape.js";
import { shellCommandVerdict } from "../domains/safety/shell-command-verdict.js";
import { checkGitFields, isGitInspectOp } from "../tools/git-inspect.js";
import { shellCommandOnlyReads } from "./loop-guard-repeat.js";
import type { AgentToolResult } from "./types.js";

/** Exact error text returned for a mutating tool call held after an earlier failure in the same response. */
export const MUTATION_HOLD_MESSAGE = "held: an earlier change in this response failed";

/** Whether a shell command may mutate state; reads and pure checks (item 303) return false. */
function bashCommandMutates(command: unknown): boolean {
	if (typeof command !== "string" || command.trim().length === 0 || shellCommandOnlyReads(command)) return false;
	const verdict = shellCommandVerdict(command, false);
	return verdict !== "inspection" && (verdict !== "check" || !isPureCheckCommand(command));
}

/**
 * Whether one tool call may change state (write, edit, mutating bash/git/panes, dispatch-class except steer cancel,
 * unclassified MCP tools, or a gateway chain with a mutating step). Expects canonical PanCode names (Claude SDK calls
 * map through `mapClaudeToolCall` first) or external `mcp__<server>__<tool>` names. Reads, pure checks, verify,
 * ledger/tasks/finish, and steer cancel return false so they still run after an earlier failed change in the same
 * response.
 */
export function isMutatingToolCall(toolName: string, rawArgs: unknown): boolean {
	const { toolName: name, args } = effectiveToolCall(toolName, rawArgs);
	if (name === ToolNames.Gateway) {
		return (
			args?.op === "chain" &&
			Array.isArray(args.steps) &&
			args.steps.some(
				(step) => isRecord(step) && typeof step.capability === "string" && isMutatingToolCall(step.capability, step.args),
			)
		);
	}
	if (name === ToolNames.Bash) return bashCommandMutates(args?.command);
	if (name === ToolNames.Git) {
		const fields = checkGitFields(args ?? {});
		return fields.ok && !isGitInspectOp(fields.op);
	}
	if (name === ToolNames.Verify) return false;
	if (name === ToolNames.Panes && args?.action === "open") return bashCommandMutates(args.command);
	const classified = classify({ tool: name, ...(args !== undefined ? { args } : {}) });
	if (classified.reasons.includes(STEER_CANCEL_REASON)) return false;
	// Every MCP tool except resource reads is held because the loop cannot see the operator's per-tool class.
	if (classified.actionClass === "unknown") {
		if (isMcpToolName(name)) return !isMcpResourceCapability(name.slice(name.lastIndexOf("__") + 2));
		// Claude SDK external MCP tool names use `mcp__<server>__<tool>` (double underscore after `mcp`).
		if (name.startsWith("mcp__") && name.lastIndexOf("__") > 4) {
			return !isMcpResourceCapability(name.slice(name.lastIndexOf("__") + 2));
		}
		return false;
	}
	return classified.actionClass !== "read";
}

/** Whether a tool result's details carry a structured refusal that changed nothing (item 342). */
function isStructuredRefusal(details: unknown): boolean {
	return isRecord(details) && isRecord(details.refusal) && typeof details.refusal.kind === "string";
}

export interface MutationOutcome {
	mutating: boolean;
	isError: boolean;
	details?: unknown;
	blockedByHook?: boolean;
}

/**
 * Per-response mutation hold state shared across sequential native loops and concurrent SDK callbacks.
 * Call `reset()` at each new assistant response / turn boundary.
 */
export class MutationHoldTracker {
	private failed = false;
	private queue: Promise<void> = Promise.resolve();

	/** Whether a call with the given mutating classification must be held now. */
	shouldHold(mutating: boolean): boolean {
		return this.failed && mutating;
	}

	/** Record the settled outcome of one tool call; arms the hold only on a real mutating failure. */
	recordOutcome(outcome: MutationOutcome): void {
		if (outcome.isError && outcome.mutating && !isStructuredRefusal(outcome.details) && outcome.blockedByHook !== true) {
			this.failed = true;
		}
	}

	/** Build the canonical error result for a held call. */
	heldResult(): AgentToolResult<unknown> {
		return {
			content: [{ type: "text", text: MUTATION_HOLD_MESSAGE }],
			details: {},
			isError: true,
		};
	}

	/** Clear the hold at a new assistant response or turn boundary. */
	reset(): void {
		this.failed = false;
	}

	/**
	 * Run a mutating SDK callback strictly after any earlier mutating callback in flight so concurrent sibling
	 * mutations in the same response cannot race past an in-flight failure.
	 */
	serialize<T>(fn: () => Promise<T>): Promise<T> {
		const previous = this.queue;
		let release!: () => void;
		this.queue = new Promise<void>((resolve) => {
			release = resolve;
		});
		return previous.then(async () => {
			try {
				return await fn();
			} finally {
				release();
			}
		});
	}
}
