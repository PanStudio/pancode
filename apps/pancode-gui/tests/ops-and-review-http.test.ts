// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import assert from "node:assert/strict";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { Static } from "typebox";
import { Empty, Problem } from "../contracts/common.js";
import { EvidenceDetail, EvidencePage } from "../contracts/evidence.js";
import { Councils, DispatchRuns, FleetGates, FleetRootDetail, FleetRoots, FleetRunRecord } from "../contracts/fleet.js";
import { Accepted } from "../contracts/operations.js";
import { UsageReport } from "../contracts/reports.js";
import { MemoryPending, TrustPreview } from "../contracts/review.js";
import { SnapshotList, SnapshotOutcome, SnapshotPlan, TranscriptDownload } from "../contracts/rewind.js";
import { reportCostDisplays } from "../server/services/cost-display.js";
import { harness, json, terminal } from "./harness/app.js";
import { seedEvidence, seedFleet, seedReports, sourceCliEnv } from "./harness/hub-fixture.js";

describe("ops and review HTTP", { concurrency: 4 }, () => {
	describe("fleet HTTP", { concurrency: false }, () => {
		let h: Awaited<ReturnType<typeof harness>>;

		before(async () => {
			h = await harness({}, { lanes: "reads", autoClose: false });
		});

		after(async () => {
			await h.close();
		});

		test("fleet inventory distinguishes an absent store from a present empty store", async () => {
			const absentRoots = await json(await h.request("/api/fleet/runs"), FleetRoots);
			const absentDispatches = await json(await h.request("/api/fleet/dispatches"), DispatchRuns);
			assert.equal(absentRoots.present, false);
			assert.equal(absentDispatches.present, false);
			assert.deepEqual(absentRoots.items, []);
			assert.deepEqual(absentDispatches.items, []);
			await mkdir(join(h.home.path, "state/fleet-runs"), { recursive: true });
			await writeFile(join(h.home.path, "state/runs.json"), "[]");
			const emptyRoots = await json(await h.request("/api/fleet/runs"), FleetRoots);
			const emptyDispatches = await json(await h.request("/api/fleet/dispatches"), DispatchRuns);
			assert.equal(emptyRoots.present, true);
			assert.equal(emptyDispatches.present, true);
			assert.deepEqual(emptyRoots.items, []);
			assert.deepEqual(emptyDispatches.items, []);
		});

		test("fleet REST: every durable root paginates once across pages, corrupt rows and escaping links stay isolated", async () => {
			const seeded = await seedFleet(h.home.path, h.home.env, 30);
			const ledger = await readFile(join(h.home.path, "state/runs.json"), "utf8");
			const visited: string[] = [];
			let cursor: string | null = null;
			do {
				const response = await h.request(`/api/fleet/runs?limit=7${cursor ? `&cursor=${cursor}` : ""}`);
				assert.equal(response.status, 200);
				const page = await json(response, FleetRoots);
				visited.push(...page.items.map((row) => row.id));
				cursor = page.nextCursor;
			} while (cursor);
			assert.equal(visited.length, seeded.count);
			assert.equal(new Set(visited).size, seeded.count);
			assert.equal(visited[0], "fleet-029");
			assert.equal(visited.at(-1), "fleet-000");
			const run = await json(await h.request("/api/fleet/runs/fleet-029"), FleetRootDetail);
			assert.equal(run.steps[0]?.output, "Fixture step passed.");
			assert.equal(run.evidence.runId, "fleet-029");
			assert.deepEqual(
				run.councils.councils[0]?.members[0]?.turns.map((turn) => turn.round),
				[1, 2],
			);
			assert.equal(run.councils.councils[0]?.roundsPlanned, 2);
			assert.equal(run.gates.decisions[0]?.outcome, "pass");
			assert.equal(run.gates.decisions[0]?.id, seeded.gateId);
			const dispatches = (await json(await h.request("/api/fleet/dispatches"), DispatchRuns)).items;
			assert.equal(dispatches.length, 3);
			assert.equal(dispatches.find((row) => row.id === "member-two")?.evidence.integrity.state, "verified");
			assert.equal(dispatches.find((row) => row.id === "member-two")?.evidence.sealed?.outcome, "succeeded");
			assert.equal((await json(await h.request("/api/fleet/councils"), Councils)).councils.length, 1);
			assert.equal((await json(await h.request("/api/fleet/gates"), FleetGates)).decisions.length, 1);
			// A run's evidence comes through its seal check; the settled record leaves only when asked for (#434 §11.3).
			const brief = await json(await h.request("/api/fleet/runs/member-two/record"), FleetRunRecord);
			assert.equal(brief.record, null);
			assert.equal(brief.evidence.runId, "member-two");
			assert.equal(brief.evidence.integrity.state, "verified");
			const full = (path: string) => h.request(`${path}?include=full`);
			const record = (await json(await full("/api/fleet/runs/member-two/record"), FleetRunRecord)).record;
			assert.equal(record?.settled?.agentId, "researcher");
			assert.equal(record?.seal?.status, "verified");
			// "escape" is in no listing, so the served-id window refuses it before the
			// adapter runs; the symlink containment is asserted where it now lives.
			assert.equal((await h.request("/api/fleet/runs/escape/record")).status, 403);
			assert.equal((await h.request("/api/fleet/runs/missing")).status, 404);
			for (const query of ["limit=0", "limit=1.5", "limit=101", "cursor=broken"])
				assert.equal((await h.request(`/api/fleet/runs?${query}`)).status, 422);
			assert.equal((await h.post("/api/fleet/runs")).status, 405);
			assert.equal(await readFile(join(h.home.path, "state/runs.json"), "utf8"), ledger);
			await writeFile(join(h.home.path, "state/runs.json"), " ".repeat(8 * 1024 * 1024 + 1));
			const oversized = await h.request("/api/fleet/dispatches");
			assert.equal(oversized.status, 503, "An unreadable ledger must not masquerade as empty history");
			assert.equal((await oversized.json()).code, "unavailable");
			assert.equal((await h.request("/api/meta")).status, 200);
		});
	});

	describe("reports HTTP", () => {
		test("usage DTO bridge reports canonical workspace usage and an empty workspace", async () => {
			const h = await harness({}, { lanes: false });
			try {
				const workspace = await h.workspaces.open(h.home.path);
				const path = `/api/workspaces/${workspace.id}/usage`;
				const empty = await json(await h.request(path), UsageReport);
				assert.equal(empty.facts.find((row) => row.name === "sessions")?.values.display, "0");
				const judge = empty.facts.find((row) => row.name === "safety-judge")?.values as
					| Record<string, { display: string }>
					| undefined;
				assert.equal(judge?.reviewed?.display, "0");
				await seedReports(h.home.path, h.home.env);
				const report = await json(await h.request(path), UsageReport);
				assert.equal(report.facts.find((row) => row.name === "sessions")?.values.display, "1");
				// Spend is the read model's, worded by the canonical renderer; the server only checked each row's shape (#434).
				const spend = report.facts.find((row) => row.name === "telemetry-cost" && row.values.groupBy === "role")?.values
					.report as { total: Record<"calls" | "tokens" | "usd", { display: string }> } | undefined;
				assert.deepEqual(
					[spend?.total.calls.display, spend?.total.tokens.display, spend?.total.usd.display],
					["2", "44", "~$0.02 est"],
				);
				const fields = report.facts.find((row) => row.name === "telemetry-tokens")?.values.tokens as
					| Record<string, { display: string }>
					| undefined;
				assert.deepEqual(
					["input", "output", "cacheRead", "cacheWrite", "reasoning", "total"].map((key) => fields?.[key]?.display),
					["14", "10", "20", "0", "4", "44"],
				);
				const foreign = join(h.home.path, "another-workspace");
				await mkdir(foreign);
				const other = await h.workspaces.open(foreign);
				const isolated = await json(await h.request(`/api/workspaces/${other.id}/usage`), UsageReport);
				assert.equal(isolated.facts.find((row) => row.name === "sessions")?.values.display, "0");
				assert.equal((await h.request(`${path}?repo=/arbitrary`)).status, 422);
				assert.equal((await h.request(`${path}?days=1`)).status, 422);
				assert.equal(h.cli.activeCount, 0);
			} finally {
				await h.close();
			}
		});

		test("report limits carry server-rendered displays beside their numbers (#434)", () => {
			const rendered = reportCostDisplays({
				costCap: { maxUsd: 2 },
				route: { totalCostUpperBoundUsd: 0.25, ceilingUsd: null },
			});
			assert.deepEqual(rendered, {
				costCap: { maxUsd: 2, maxUsdDisplay: "$2.00" },
				route: {
					totalCostUpperBoundUsd: 0.25,
					totalCostUpperBoundUsdDisplay: "$0.25",
					ceilingUsd: null,
					ceilingUsdDisplay: "not set",
				},
			});
		});
	});

	describe("review HTTP", { concurrency: true }, () => {
		test("project settings are previewed, refused on a stale hash and trusted through the CLI", async () => {
			const h = await harness({}, { env: sourceCliEnv, lanes: false });
			try {
				await mkdir(join(h.home.path, ".pancode"), { recursive: true });
				await writeFile(join(h.home.path, ".pancode/settings.yaml"), "version: 1\n");
				const workspace = await h.workspaces.open(h.home.path),
					path = `/api/workspaces/${workspace.id}/trust/settings`;
				const read = async () => {
					const response = await h.request(path);
					assert.equal(response.status, 200, await response.clone().text());
					return json(response, TrustPreview);
				};
				const before = await read();
				assert.match(before.files[0]?.path ?? "", /settings\.yaml$/u);
				assert.equal(before.verdict, "untrusted");
				assert.ok(before.contentHash);

				const stale = await h.post(path, { hash: "0".repeat(64) });
				assert.equal(stale.status, 409, await stale.clone().text());
				const problem = await json(stale, Problem);
				assert.equal(problem.code, "conflict");
				assert.equal(problem.detail, "The files changed after you opened this review.");

				const approved = await h.post(path, { hash: before.contentHash });
				assert.equal(approved.status, 200, await approved.clone().text());
				assert.deepEqual(await json(approved, Empty), {});
				assert.equal((await read()).verdict, "trusted");
				assert.equal((await h.post(path, { hash: "not-a-hash" })).status, 422);
				assert.equal((await h.request(`/api/workspaces/${workspace.id}/trust/secrets`)).status, 422);
			} finally {
				await h.close();
			}
		});

		test("pending lessons list only unapproved records and an approval removes one", async () => {
			const h = await harness({}, { env: sourceCliEnv, lanes: false });
			try {
				const record = (id: string, approved: boolean, patch: Record<string, unknown> = {}) => ({
					id,
					scope: "global",
					key: `lesson-${id}`,
					lesson: `Lesson ${id}.`,
					evidenceRefs: ["run:synthetic"],
					appliesWhen: ["installing dependencies"],
					avoidWhen: [],
					confidence: 0.8,
					createdAt: "2026-09-21T00:00:00.000Z",
					approved,
					...patch,
				});
				// The scratch home's PANCODE_DATA_DIR.
				const dataDir = join(h.home.path, "data");
				await mkdir(join(dataDir, "memory"), { recursive: true });
				await writeFile(
					join(dataDir, "memory/records.json"),
					JSON.stringify({
						version: 2,
						records: [
							record("mem-00000000000000a1", false),
							record("mem-00000000000000a2", true),
							record("mem-00000000000000a3", false, { rejectedAt: "2026-09-22T00:00:00.000Z" }),
							record("mem-00000000000000a4", false, { createdAt: "2026-09-23T00:00:00.000Z" }),
						],
					}),
				);
				const workspace = await h.workspaces.open(h.home.path),
					base = `/api/workspaces/${workspace.id}/memory`;
				const pending = async () => {
					const response = await h.request(`${base}/pending`);
					assert.equal(response.status, 200, await response.clone().text());
					return (await json(response, MemoryPending)).records.map((row) => row.id);
				};
				assert.deepEqual(await pending(), ["mem-00000000000000a4", "mem-00000000000000a1"]);

				const approved = await h.post(`${base}/mem-00000000000000a1`, { decision: "approve" });
				assert.equal(approved.status, 200, await approved.clone().text());
				assert.deepEqual(await json(approved, Empty), {});
				assert.deepEqual(await pending(), ["mem-00000000000000a4"]);

				const missing = await h.post(`${base}/mem-00000000000000ff`, { decision: "reject" });
				assert.equal(missing.status, 409, await missing.clone().text());
				assert.equal((await json(missing, Problem)).detail, "Lesson mem-00000000000000ff is no longer waiting for review.");
				assert.equal((await h.post(`${base}/--help`, { decision: "approve" })).status, 422);
			} finally {
				await h.close();
			}
		});
	});

	describe("rewind HTTP", { concurrency: false }, () => {
		let h: Awaited<ReturnType<typeof harness>>;
		let workspaceId: string;

		before(async () => {
			h = await harness({}, { scenario: "markdown", lanes: false, autoClose: false });
			workspaceId = (await h.workspaces.open(h.home.path)).id;
		});

		after(async () => {
			await h.close();
		});

		test("snapshot routes read the agent's snapshots and refuse a restore while a turn runs", {
			timeout: 15000,
		}, async () => {
			const session = await h.supervisor.open(workspaceId);
			const base = `/api/sessions/${session.id}`;
			const list = await json(await h.request(`${base}/snapshots`), SnapshotList);
			assert.deepEqual(
				list.snapshots.map((row) => [row.n, row.differs]),
				[
					[2, 2],
					[1, 0],
				],
			);
			const plan = await json(await h.request(`${base}/snapshots/2`), SnapshotPlan);
			assert.equal(plan.kind, "plan");
			assert.equal((await h.request(`${base}/snapshots/0`)).status, 422);
			const { turnId } = h.supervisor.startTurn(session.id, "[stream]");
			const refused = await h.post(`${base}/snapshots/2/restore`, {});
			assert.equal(refused.status, 409);
			assert.equal((await json(refused, Problem)).code, "conflict");
			await h.supervisor.cancel(session.id, turnId);
		});

		test("snapshot restore returns the outcome and the undo point once the task is idle", {
			timeout: 15000,
		}, async () => {
			const session = await h.supervisor.open(workspaceId);
			const restored = await h.post(`/api/sessions/${session.id}/snapshots/2/restore`, {});
			assert.equal(restored.status, 200);
			const outcome = await json(restored, SnapshotOutcome);
			assert.equal(outcome.kind, "restored");
			assert.equal(outcome.kind === "restored" ? outcome.undo : null, 3);
		});

		test("a transcript download carries the export back and leaves nothing in the project", {
			timeout: 15000,
		}, async () => {
			const session = await h.supervisor.open(workspaceId);
			const response = await h.request(`/api/sessions/${session.id}/transcript?format=markdown`);
			assert.equal(response.status, 200);
			const file = await json(response, TranscriptDownload);
			assert.equal(file.mediaType, "text/markdown");
			assert.match(file.filename, /\.md$/);
			assert.ok(file.text.length > 0);
			const left = await readdir(join(h.home.path, ".pancode", "exports")).catch(() => []);
			assert.deepEqual(left, []);
			assert.equal((await h.request(`/api/sessions/${session.id}/transcript?format=pdf`)).status, 422);
		});
	});

	describe("evidence HTTP", { concurrency: false }, () => {
		let h: Awaited<ReturnType<typeof harness>>;
		let seeded: Awaited<ReturnType<typeof seedEvidence>>;

		before(async () => {
			h = await harness({}, { lanes: "reads", autoClose: false });
			// The source worker imports the evidence adapter through tsx on its first call, which
			// under a parallel tier with a cold transform cache outlasts the 10 s read deadline.
			// Pay that import here on its own budget so every asserted read keeps the shipped deadline.
			await h.reads.call("evidence.read", { kind: "list", limit: 1 }, { deadlineMs: 60_000 });
		});

		after(async () => {
			await h.close();
		});

		test("evidence inventory distinguishes an absent run store from a present empty one", async () => {
			const absent = await json(await h.request("/api/evidence"), EvidencePage);
			assert.equal(absent.present, false);
			assert.deepEqual(absent.items, []);
			await mkdir(join(h.home.path, "state/telemetry/runs"), { recursive: true });
			const empty = await json(await h.request("/api/evidence"), EvidencePage);
			assert.equal(empty.present, true);
			assert.deepEqual(empty.items, []);
		});

		test("evidence REST pages all 25 runs newest first with their sealed assessments and admitted provenance", async () => {
			seeded = await seedEvidence(h.home.path, h.home.env, 25);
			const visited: string[] = [];
			let cursor: string | null = null;
			do {
				const page: Static<typeof EvidencePage> = await json(
					await h.request(`/api/evidence?limit=7${cursor ? `&cursor=${cursor}` : ""}`),
					EvidencePage,
				);
				visited.push(...page.items.map((row) => row.run.runId));
				// Totals arrive worded by the server; the browser shows the strings and sums nothing (#434).
				for (const row of page.items) {
					assert.equal(row.run.integrity, "verified");
					assert.ok(row.run.assessedAt);
					assert.equal(typeof row.run.quantities?.tokens.display, "string");
					assert.equal(typeof row.run.quantities?.usd.display, "string");
				}
				cursor = page.nextCursor;
			} while (cursor);
			assert.equal(visited.length, 25);
			assert.equal(new Set(visited).size, 25);
			assert.equal(visited[0], "evidence-024");
			// A compromised card names the check that decided it, in the TUI worker card's words, while an intact run that
			// observed nothing reads as unverified; a newcomer could not tell which runs the count blamed (R2-F11).
			const first: Static<typeof EvidencePage> = await json(await h.request("/api/evidence?limit=2"), EvidencePage);
			assert.deepEqual(
				first.items.map(({ run, verdict, reason }) => [run.runId, run.integrity, verdict, reason]),
				[
					["evidence-024", "verified", "unverified", "unverified: no checks observed, no independent review"],
					["evidence-023", "verified", "compromised", "not trusted: validation failed, no independent review"],
				],
			);
			const failed = await json(await h.request("/api/evidence/evidence-023"), EvidenceDetail);
			assert.equal(failed.reason, "not trusted: validation failed, no independent review");
			const detail = await json(await h.request("/api/evidence/evidence-024"), EvidenceDetail);
			assert.equal(detail.summary.axes.artifactIntegrity, "verified");
			assert.equal(Object.keys(detail.summary.axes).length, 5);
			assert.equal(detail.summary.verdict, detail.verdict);
			assert.match(detail.provenance.lines.join(" "), /step 2.*earlier-run/);
			// An id this host never served is refused, not looked up: 404 would claim a
			// search that did not happen. tests/artifact-window.test.ts owns that rule.
			assert.equal((await h.request("/api/evidence/missing")).status, 403);
			for (const query of ["limit=0", "limit=101", "cursor=broken"])
				assert.equal((await h.request(`/api/evidence?${query}`)).status, 422);
		});

		test("real CLI rechecks a tampered run seal truthfully", async () => {
			const workspace = await h.workspaces.open(h.home.path);
			// The dispatch listing is what makes the run id referenceable at all.
			await h.request("/api/fleet/dispatches");
			const verify = async () => {
				const accepted = await json(await h.post(`/api/workspaces/${workspace.id}/runs/${seeded.runId}/verify`), Accepted);
				const operation = await terminal(h.operations, accepted.operationId, 30_000);
				assert.ok(
					operation.status === "succeeded" &&
						"kind" in operation.result &&
						operation.result.kind === "run-record-verification",
					JSON.stringify(operation),
				);
				return operation.result.verification;
			};
			assert.equal((await verify()).state, "verified");
			// A rewritten object: the seal lists the object's digest, which no longer matches (#434).
			const objects = join(h.home.path, "state/telemetry/runs", seeded.runId, "objects");
			const [object] = await readdir(objects);
			assert.ok(object);
			const stored = await readFile(join(objects, object), "utf8");
			await writeFile(join(objects, object), stored.replace('"version":1', '"version":2'));
			const failed = await verify();
			assert.equal(failed.state, "failed");
			assert.equal(failed.reason, "object-mismatch");
			assert.equal(h.cli.activeCount, 0);
		});
	});
});
