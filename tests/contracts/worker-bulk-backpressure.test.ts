// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { match, ok, strictEqual } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import { isDeterministicOutcomeCode } from "../../src/domains/dispatch/backoff.js";
import { spawnWorkerProcess } from "../../src/domains/dispatch/worker-spawn.js";
import litellm from "../../src/domains/providers/runtimes/protocol/litellm.js";
import { makeDispatchBundle } from "../harness/dispatch.js";
import { dispatchStubContext } from "../harness/dispatch-stub-context.js";
import { closeServer, readRequestBody } from "../harness/openai-compat-fixture.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";

const WORKER_ENTRY = fileURLToPath(new URL("../../dist/worker/entry.js", import.meta.url));

/** One OpenAI-compatible endpoint that counts every request a worker sends it. */
async function withModelFixture(run: (url: string, requests: () => number) => Promise<void>): Promise<void> {
	let requests = 0;
	const server = createServer(async (req, res) => {
		await readRequestBody(req);
		requests += 1;
		res.setHeader("content-type", "text/event-stream");
		const chunk = {
			model: "fixture",
			choices: [{ index: 0, delta: { role: "assistant", content: "done" }, finish_reason: "stop" }],
		};
		res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	try {
		await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, () => requests);
	} finally {
		await closeServer(server);
	}
}

// Keep #425 out of the concurrent block above: stallUntilExited blocks this
// process's event loop with Atomics.wait for 2-3 s, which would starve the
// sibling Stop cleanup-bound assertions.
describe("bulk-lane backpressure (stalled drain)", () => {
	// #425: in 0.6.3 two detached coders finished while the orchestrator's main
	// thread was starved. Each gave up its stdout drain after 2 s and exited 0,
	// the final frames were lost, and dispatch sealed the clean exit as a
	// missing final result that was never retried. Blocking this process from
	// the admit until the worker exits reproduces that stall.
	it("fails a finished worker whose output the orchestrator could not drain", {
		timeout: 90_000,
		skip: process.platform !== "linux",
	}, async () => {
		const env = await isolatePancodeEnv("pancode-worker-starved-drain-");
		try {
			process.env.PANCODE_WORKER_FAUX = "1";
			// message_end and agent_end each carry the whole answer, more than a
			// stdio socket buffers, so the tail waits in the worker for a reader.
			process.env.PANCODE_WORKER_FAUX_TEXT = "final answer ".repeat(9000);
			await withModelFixture(async (url, requests) => {
				const settings = structuredClone(DEFAULT_SETTINGS);
				settings.fleet.retry.maxRetries = 0;
				settings.connections = [{ id: "fixture", runtime: "litellm", url, defaultModel: "fixture" }];
				settings.routes.agents = "fixture/fixture";
				let exitedWhileStalled = false;
				const bundle = makeDispatchBundle(dispatchStubContext({ settings, runtime: litellm }), {
					spawnWorker: (spec, options) => {
						const worker = spawnWorkerProcess(process.execPath, [WORKER_ENTRY], spec, {
							...options,
							onAnnounce: (attestation) => {
								options?.onAnnounce?.(attestation);
								// The admit is written in this tick; the stall starts in the next.
								setImmediate(() => {
									exitedWhileStalled = stallUntilExited(worker.pid as number, 12_000);
								});
							},
						});
						return worker;
					},
				});
				try {
					await bundle.extension.start();
					const run = await bundle.contract.dispatch({
						agentId: "scout",
						executionRole: "explorer",
						task: "Reply with a short response.",
						cwd: env.dir,
						requestOrigin: "internal",
						resultContractOverride: { kind: "external-delegation" },
					});
					const receipt = await run.finalPromise;
					ok(exitedWhileStalled, "the worker exits on its own drain bound while nothing reads it");
					strictEqual(requests(), 0);
					strictEqual(receipt.outcome, "failed");
					strictEqual(receipt.exitCode, 1);
					match(receipt.outcomeDetail ?? "", /bulk output incomplete: stdout did not drain within 2000 ms/u);
					strictEqual(isDeterministicOutcomeCode(receipt.outcomeCode), false);
				} finally {
					await bundle.extension.stop?.();
				}
			});
		} finally {
			env.restore();
		}
	});
});

/**
 * Hold this thread the way a saturated orchestrator did, reading nothing,
 * until `pid` is a zombie. Returns false when `capMs` passes first.
 */
function stallUntilExited(pid: number, capMs: number): boolean {
	const startedAt = performance.now();
	const pause = new Int32Array(new SharedArrayBuffer(4));
	while (performance.now() - startedAt < capMs) {
		let state: string | undefined;
		try {
			state = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]?.[0];
		} catch {
			return true;
		}
		if (state === "Z") return true;
		Atomics.wait(pause, 0, 0, 25);
	}
	return false;
}
