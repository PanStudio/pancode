// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, rejects, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import { AssignmentRegistry } from "../../src/domains/dispatch/assignment.js";
import type { CapacityLease } from "../../src/domains/dispatch/capacity-lease.js";
import { acquireLaunch } from "../../src/domains/dispatch/launch-acquisition.js";
import { finishRunResult } from "../../src/domains/dispatch/run-settlement.js";

import { fixtureEnvelope, fixtureReceiptDraft } from "../harness/receipt.js";

describe("dispatch assignment lifecycle", () => {
	it("deduplicates opens and attempts, then finalizes the attached terminal", async () => {
		const registry = new AssignmentRegistry();
		const policy = { maxRetries: 1, failover: "approved" as const, allowedCandidates: [] };
		const opened = registry.open("run-root", policy);
		strictEqual(registry.open("run-root", policy).terminal, opened.terminal);
		registry.recordAttempt(opened.id, {
			runId: "run-root",
			attempt: 0,
			outcome: "failed",
			node: { id: "local", kind: "local" },
			runDigest: "digest-0",
			retryReason: "worker-runtime",
		});
		registry.recordAttempt(opened.id, {
			runId: "run-root",
			attempt: 0,
			outcome: "failed",
			node: null,
			runDigest: "duplicate",
			retryReason: null,
		});
		registry.recordAttempt(opened.id, {
			runId: "run-retry",
			attempt: 1,
			outcome: "succeeded",
			node: { id: "mini", kind: "ssh", host: "mini.lan" },
			runDigest: "digest-1",
			retryReason: null,
		});
		const envelope = fixtureEnvelope("run-retry");
		const receipt = finishRunResult(fixtureReceiptDraft(envelope), envelope, {
			terminal: { terminalReason: "completed" },
			processExitCode: envelope.exitCode,
			frameType: null,
			usage: undefined,
		}).result;
		registry.settle(opened.id, receipt, "succeeded");
		strictEqual((await opened.terminal).runId, "run-retry");
		const final = registry.get(opened.id);
		strictEqual(final?.status, "succeeded");
		deepStrictEqual(
			final?.attempts.map(({ runId }) => runId),
			["run-root", "run-retry"],
		);
	});

	it("releases the held capacity when a launch fails between admission and the ledger", async () => {
		const released: string[] = [];
		const launchFor = (assignmentId: string, signal?: AbortSignal, throwOnRelease = false) =>
			acquireLaunch({
				admit: async () => ({ leaseId: `lease-${assignmentId}`, assignmentId }) as CapacityLease,
				controller: {
					release: (leaseId) => {
						released.push(leaseId);
						if (throwOnRelease) throw new Error("capacity lock busy");
						return true;
					},
					releaseAssignment: () => false,
				},
				requireLedger: () => {
					throw new Error("ledger unavailable");
				},
				ownsAssignment: true,
				signal,
			});
		await rejects(launchFor("no-ledger"), /ledger unavailable/);
		await rejects(launchFor("release-throws", undefined, true), /ledger unavailable/);
		const aborted = new AbortController();
		aborted.abort();
		await rejects(launchFor("aborted", aborted.signal));
		deepStrictEqual(released, ["lease-no-ledger", "lease-release-throws", "lease-aborted"]);

		const releasedAssignments: string[] = [];
		const adopted = await acquireLaunch({
			admit: async () => ({ leaseId: "lease-adopted", assignmentId: "pending-adopted" }) as CapacityLease,
			controller: {
				release: () => {
					throw new Error("slot guard should be owned after adopt");
				},
				releaseAssignment: (assignmentId) => {
					releasedAssignments.push(assignmentId);
					throw new Error("capacity lock busy");
				},
			},
			requireLedger: () => ({}) as never,
			ownsAssignment: true,
		});
		adopted.adopt("adopted-run");
		adopted.fail();
		adopted.fail();
		deepStrictEqual(releasedAssignments, ["adopted-run"]);
	});
});
