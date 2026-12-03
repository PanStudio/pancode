// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** PanCode's supported managed CLI connectors. Each peer owns its wire parser and permissions. */

import { startClaudeCodeWorkerRun } from "../claude/subprocess-runtime.js";
import { startCodexCliWorkerRun } from "../codex/subprocess-runtime.js";
import { observeExternalWorkerRun } from "../external-call-telemetry.js";
import type { AgentMessage } from "../types.js";
import { assistantMessageText } from "../worker-assistant-reply.js";
import { finalOnlyContractRepairs } from "../worker-result-contract.js";
import type { WorkerEventEmit, WorkerRunHandle, WorkerRunInput } from "../worker-run-types.js";
import { SUBPROCESS_WORKER_CAPABILITIES, type WorkerAdapterCapabilities } from "../worker-runtime-capabilities.js";
import { startJsonlCliRun } from "./jsonl-runner.js";
import { OPENCODE_CLI_CONNECTOR } from "./opencode.js";
import { startPiCliWorkerRun } from "./pi.js";

interface ExternalCliConnector {
	runtimeId: string;
	readonly capabilities: Readonly<WorkerAdapterCapabilities>;
	start(input: WorkerRunInput, emit: WorkerEventEmit): WorkerRunHandle;
}

const CONNECTORS: ReadonlyArray<ExternalCliConnector> = [
	{ runtimeId: "claude-code", capabilities: SUBPROCESS_WORKER_CAPABILITIES, start: startClaudeCodeWorkerRun },
	{ runtimeId: "codex-cli", capabilities: SUBPROCESS_WORKER_CAPABILITIES, start: startCodexCliWorkerRun },
	{
		runtimeId: "opencode-cli",
		capabilities: SUBPROCESS_WORKER_CAPABILITIES,
		start: (input, emit) => startJsonlCliRun(OPENCODE_CLI_CONNECTOR, input, emit),
	},
	{ runtimeId: "pi-cli", capabilities: SUBPROCESS_WORKER_CAPABILITIES, start: startPiCliWorkerRun },
];

const BY_RUNTIME = new Map(CONNECTORS.map((connector) => [connector.runtimeId, connector]));

export function externalCliConnector(runtimeId: string): ExternalCliConnector | null {
	return BY_RUNTIME.get(runtimeId) ?? null;
}

export function startExternalCliWorkerRun(input: WorkerRunInput, emit: WorkerEventEmit): WorkerRunHandle {
	const connector = externalCliConnector(input.runtime.id);
	if (!connector) throw new Error(`no managed CLI connector for runtime '${input.runtime.id}'`);
	return observeExternalWorkerRun(
		input,
		emit,
		(observedEmit) => withResultContractRepair(input, observedEmit, connector.start),
		!["pi-cli", "opencode-cli"].includes(input.runtime.id),
	);
}

/**
 * #296: a single-shot CLI gets the native final-only repair as fresh runs on its prior output, read-only where the CLI
 * enforces it (opencode run cannot). Only the final run's agent_end reaches the parent.
 */
export function withResultContractRepair(
	input: WorkerRunInput,
	emit: WorkerEventEmit,
	start: ExternalCliConnector["start"],
): WorkerRunHandle {
	const repairs = input.resultContract && finalOnlyContractRepairs(input.resultContract, input.cwd ?? process.cwd());
	if (!repairs) return start(input, emit);
	let ended: Parameters<WorkerEventEmit>[0] | undefined;
	const held: WorkerEventEmit = (event) => {
		if (event.type === "agent_end") ended = event;
		else emit(event);
	};
	let aborted = false;
	let handle = start(input, held);
	const promise = (async () => {
		const messages: AgentMessage[] = [];
		for (;;) {
			const result = await handle.promise;
			messages.push(...result.messages);
			const text = result.exitCode === 0 && !aborted ? assistantMessageText(result.messages.at(-1)) : null;
			const verdict = text === null ? null : repairs(text);
			if (verdict === null || !("repair" in verdict)) {
				if (ended) emit(ended);
				return { ...result, messages };
			}
			const { sessionId: _sessionId, ...rest } = input;
			const task = `Your previous run ended with this result:\n${text}\n\n${verdict.repair}`;
			handle = start({ ...rest, ...(input.runtime.id === "opencode-cli" ? {} : { readOnly: true }), task }, held);
		}
	})();
	return {
		promise,
		abort(cause) {
			aborted = true;
			handle.abort(cause);
		},
	};
}
