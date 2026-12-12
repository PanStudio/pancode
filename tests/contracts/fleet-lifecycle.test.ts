// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import { isolateDispatchState, makeDispatchBundle, restoreDispatchState } from "../harness/dispatch.js";
import { dispatchStubContext } from "../harness/dispatch-stub-context.js";
import { clearScratchPancodeHome } from "../harness/scratch-env.js";

describe("fleet lifecycle boundary", () => {
	let scratch: string | null = null;
	afterEach(() => {
		if (scratch !== null) clearScratchPancodeHome(scratch);
		scratch = null;
	});

	it("walks a 2-target route chain on connection failure and records routeMove, while a 1-target route does not fail over", async () => {
		const runChainCase = async (route: string | string[]) => {
			await isolateDispatchState();
			const settings = structuredClone(DEFAULT_SETTINGS);
			settings.safety.autonomy = "yolo";
			settings.fleet.retry.maxRetries = 1;
			settings.connections = [
				{ id: "primary", runtime: "openai", defaultModel: "m1" },
				{ id: "backup", runtime: "openai", defaultModel: "m2" },
			];
			settings.routes = { coder: route };
			const spawned: Array<{ connectionId: string; modelId: string }> = [];
			const bundle = makeDispatchBundle(dispatchStubContext({ settings }), {
				spawnWorker: (spec) => {
					const attempt = spawned.length;
					spawned.push({ connectionId: spec.connection.id, modelId: spec.wireModelId });
					const failFirst = attempt === 0;
					const resultPromise = Promise.resolve(
						failFirst
							? { exitCode: 1, signal: null, stderrTail: "[worker] provider error: HTTP 503 service unavailable" }
							: { exitCode: 0, signal: null },
					);
					return {
						pid: null,
						promise: resultPromise,
						heartbeatAt: { current: Date.now(), monotonic: 0 },
						events: (async function* () {
							if (!failFirst) {
								yield {
									type: "message_end" as const,
									message: { role: "assistant" as const, stopReason: "stop" as const, content: "ok" },
								};
							}
						})(),
						abort() {},
					};
				},
			});
			await bundle.extension.start();
			try {
				const handle = await bundle.contract.dispatch({
					agentId: "coder",
					task: "Complete the task",
					executionRole: "builder",
					requestOrigin: "user",
				});
				const assignment = bundle.contract.assignments?.get(handle.runId);
				ok(assignment);
				const receipt = await assignment.terminal;
				return { spawned, receipt };
			} finally {
				await bundle.extension.stop?.();
				restoreDispatchState();
			}
		};

		const twoTarget = await runChainCase(["primary/m1", "backup/m2"]);
		deepStrictEqual(twoTarget.spawned, [
			{ connectionId: "primary", modelId: "m1" },
			{ connectionId: "backup", modelId: "m2" },
		]);
		strictEqual(twoTarget.receipt?.connectionId, "backup");
		strictEqual(twoTarget.receipt?.wireModelId, "m2");
		strictEqual(twoTarget.receipt?.routeFrom, "user:coder");
		strictEqual(twoTarget.receipt?.routeMove?.fromConnectionId, "primary");
		strictEqual(twoTarget.receipt?.routeMove?.fromModelId, "m1");

		const oneTarget = await runChainCase("primary/m1");
		deepStrictEqual(oneTarget.spawned, [
			{ connectionId: "primary", modelId: "m1" },
			{ connectionId: "primary", modelId: "m1" },
		]);
		strictEqual(oneTarget.receipt?.connectionId, "primary");
		strictEqual(oneTarget.receipt?.wireModelId, "m1");
		strictEqual(oneTarget.receipt?.routeMove, undefined);
	});
});
