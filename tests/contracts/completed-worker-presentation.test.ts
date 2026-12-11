// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { test } from "node:test";
import { finishRunResult } from "../../src/domains/dispatch/run-settlement.js";
import { stripTerminalSequences } from "../../src/engine/tui.js";
import { renderWorkerEntryLines } from "../../src/interactive/renderers/worker-entry.js";
import type { WorkerEntryState } from "../../src/session-control/worker-stream.js";
import { fixtureEnvelope, fixtureReceiptDraft } from "../harness/receipt.js";
import { settledRunTrust } from "../harness/settled-run.js";

function worker(
	text: string,
	kind: NonNullable<WorkerEntryState["result"]>["contractKind"] = "debugger-report",
): WorkerEntryState {
	const envelope = fixtureEnvelope("aa-run");
	const draft = fixtureReceiptDraft(envelope);
	draft.output = { text, truncated: false, state: "final", bytes: Buffer.byteLength(text) };
	draft.quality.resultContract = {
		sourceId: `agent-result-contract:${kind}:1`,
		validatorDigest: "a".repeat(64),
		conformance: "pass",
		quality: "unmeasured",
	};
	const trust = settledRunTrust(
		finishRunResult(draft, envelope, {
			terminal: { terminalReason: draft.terminalReason ?? "completed" },
			processExitCode: envelope.exitCode,
			frameType: null,
			usage: undefined,
		}).result,
	);
	return {
		assignmentId: "a",
		runId: "aa-run",
		origin: "agent",
		agentId: "debugger",
		runtime: { kind: "pancode", connectionId: "test", wireModelId: "test" },
		text,
		droppedLines: 0,
		tools: [],
		attempts: [],
		pending: false,
		result: { trust, outcome: "succeeded", contract: "pass", contractKind: kind },
	};
}

const plain = (rows: readonly string[]) => rows.map(stripTerminalSequences).join("\n");

test("export retains raw structured fields, source precision and secret redaction", () => {
	const raw =
		'{"diagnosis":"Investigate","reproduction":"unknown","evidence":[],"number":9007199254740993,"token":"x","context":"API_KEY=fixture-secret"}';
	const entry = worker(raw);
	const output = plain(renderWorkerEntryLines(entry, 120, { unbounded: true }));
	assert.match(output, /"diagnosis"/);
	assert.match(output, /9007199254740993/);
	assert.doesNotMatch(output, /fixture-secret/);
	assert.equal(entry.text, raw);
});
