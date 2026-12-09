// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import { Value } from "typebox/value";
import { Problem } from "../contracts/common.js";
import type { Event } from "../contracts/events.js";
import { Meta } from "../contracts/meta.js";
import { Accepted, Operation } from "../contracts/operations.js";
import { Programs } from "../contracts/programs.js";
import { routes } from "../contracts/routes.js";
import { auth, networkHosts } from "../server/http/auth.js";
import { problemResponse } from "../server/http/problem.js";
import { staticClient } from "../server/http/static.js";
import { restrictNetwork } from "../server/network-policy.js";
import { listenAddress } from "../server/options.js";
import { ClientRegistry } from "../server/services/clients.js";
import { fixtureOptions, PINNED_PROGRAMS } from "./fixtures/programs.js";
import { pinnedFetcher } from "./harness/adapter.js";
import { harness, json, terminal } from "./harness/app.js";
import { exchangeLaunchTicket } from "./harness/exchange.js";
import { scratchHome } from "./harness/scratch-home.js";
import { quantitiesOf, telemetryLies } from "./harness/telemetry-fixture.js";
import { traceFixture } from "./harness/trace-fixture.js";

describe("policy, meta, programs and traces HTTP", { concurrency: 4 }, () => {
	describe("egress policy", () => {
		test("ambient network is denied; injected registry downloads complete across the worker boundary", async (t) => {
			await assert.rejects(globalThis.fetch("https://fixture.invalid"), /forbidden/);
			const previous = restrictNetwork();
			t.after(() => {
				globalThis.fetch = previous;
			});
			await assert.rejects(globalThis.fetch("https://fixture.invalid"), /pinned programs/);
			let calls = 0;
			const fixture = fixtureOptions();
			const fetcher = pinnedFetcher(fixture.pins, async () => {
				calls++;
				return Buffer.from("fixture");
			});
			for (const url of [
				"http://localhost:1234",
				"https://fixture.invalid/asciinema?redirect=elsewhere",
				"https://fixture.invalid.evil/asciinema",
			])
				await assert.rejects(fetcher(url), /outside the pinned/);
			assert.equal(calls, 0);
			await fetcher("https://fixture.invalid/asciinema");
			assert.equal(calls, 1);
			const h = await harness();
			t.after(h.close);
			const operation = await json(await h.post("/api/programs/asciinema/install"), Accepted);
			assert.equal((await terminal(h.operations, operation.operationId)).status, "succeeded");
		});
	});

	describe("process policy", { concurrency: true }, () => {
		test("pin allowlist rejects arbitrary URLs before the injected fetcher is called", async () => {
			let calls = 0;
			const fixture = fixtureOptions();
			const fetcher = pinnedFetcher(fixture.pins, async () => {
				calls++;
				return Buffer.from("ok");
			});
			await assert.rejects(fetcher("http://127.0.0.1:9999/private"), /outside the pinned/);
			assert.equal(calls, 0);
			await fetcher("https://fixture.invalid/asciinema");
			assert.equal(calls, 1);
		});

		test("static assets and install paths refuse symlink escape", async (t) => {
			const root = await mkdtemp(join(tmpdir(), "pancode-gui-static-"));
			t.after(() => rm(root, { recursive: true, force: true }));
			await mkdir(join(root, "client"));
			await writeFile(join(root, "secret"), "must never be served");
			await writeFile(join(root, "client/index.html"), "client");
			await symlink(join(root, "secret"), join(root, "client/leak"));
			const app = new Hono();
			app.onError(problemResponse);
			staticClient(app, join(root, "client"));
			assert.equal((await app.request("/leak")).status, 404);
			assert.equal((await app.request("/%E0.js")).status, 400);
			assert.equal((await app.request("/programs")).status, 200);
			assert.equal(await (await app.request("/programs", { method: "HEAD" })).text(), "");
			assert.equal((await app.request("/programs", { method: "POST" })).status, 405);
			const h = await harness();
			t.after(h.close);
			await mkdir(join(h.home.path, "data/tools"), { recursive: true });
			await symlink(root, join(h.home.path, "data/tools/asciinema"));
			const accepted = await json(await h.post("/api/programs/asciinema/install"), Accepted);
			const record = await terminal(h.operations, accepted.operationId);
			assert.ok(record.status === "failed");
			assert.equal(record.problem.code, "validation");
			assert.equal(await readFile(join(root, "secret"), "utf8"), "must never be served");
		});

		describe("checkout launcher signals", { concurrency: true }, () => {
			const clientDir = fileURLToPath(new URL("../dist/client/", import.meta.url));
			let temporary = false;

			before(async () => {
				// Building the client is a separate acceptance step; this test supplies a tiny app-local static
				// fixture only when neither the app's build nor the package's dist/gui/client exists yet.
				try {
					await Promise.any(
						[clientDir, fileURLToPath(new URL("../../../dist/gui/client/", import.meta.url))].map((dir) =>
							readFile(join(dir, "index.html")),
						),
					);
				} catch {
					temporary = true;
					await mkdir(clientDir, { recursive: true });
					await writeFile(join(clientDir, "index.html"), "<h1>Fixture client</h1>");
				}
			});

			after(async () => {
				if (temporary) await rm(clientDir, { recursive: true, force: true });
			});

			for (const signal of ["SIGTERM", "SIGHUP"] as const)
				test(`checkout launcher binds loopback, serves authenticated meta, and exits cleanly on ${signal}`, {
					timeout: 15000,
				}, async (t) => {
					const child = spawn(process.execPath, ["--import", "tsx", "server/main.ts", "--fixture"], {
						cwd: fileURLToPath(new URL("../", import.meta.url)),
						stdio: ["ignore", "pipe", "pipe"],
					});
					t.after(() => {
						if (child.exitCode === null) child.kill("SIGKILL");
					});
					const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
					const url = await new Promise<string>((resolve, reject) => {
						let output = "";
						child.stdout.on("data", (chunk) => {
							output += String(chunk);
							const match = output.match(/http:\/\/127\.0\.0\.1:\d+\/#ticket=[\w-]+/);
							if (match) resolve(match[0]);
						});
						child.once("error", reject);
						child.once("exit", () => reject(new Error("Server exited before printing a URL")));
					});
					const launch = new URL(url);
					const ticket = new URLSearchParams(launch.hash.slice(1)).get("ticket");
					const get = (headers: Record<string, string>) =>
						new Promise<{ status?: number; data: string }>((resolve, reject) => {
							const req = request(new URL("/api/meta", launch), { headers }, (response) => {
								let data = "";
								response.on("data", (chunk) => {
									data += String(chunk);
								});
								response.on("end", () => resolve({ ...(response.statusCode ? { status: response.statusCode } : {}), data }));
							});
							req.on("error", reject);
							req.end();
						});
					assert.equal((await get({})).status, 401);
					assert.equal((await get({ Host: "example.com" })).status, 421);
					// The printed link carries a single-use ticket; the credential it buys reads meta.
					assert.equal(
						(await get({ Authorization: `Bearer ${await exchangeLaunchTicket(launch, ticket ?? "")}` })).status,
						200,
					);
					child.kill(signal);
					// Exit code 0 means the awaited close path ran; an unhandled signal exits with null.
					assert.equal(await exited, 0);
				});
		});
	});

	describe("HTTP meta", () => {
		test("a --listen server answers to that address and its own name, and to nothing else", async () => {
			const answers = async (network: string[], headers: Record<string, string>) => {
				const app = new Hono().onError(problemResponse);
				app.use(
					"*",
					auth(
						() => "http://127.0.0.1:4343",
						new ClientRegistry(),
						() => network,
					),
				);
				app.get("/", (context) => context.text("page"));
				return (await app.request("http://unused.invalid/", { headers })).status;
			};
			const hosts = networkHosts("100.64.0.7", 4343, "Dragon");
			assert.deepEqual(hosts, ["100.64.0.7:4343", "dragon:4343"]);
			assert.deepEqual(networkHosts("fd7a:115c:a1e0::7", 4343, "a/b"), ["[fd7a:115c:a1e0::7]:4343"]);
			for (const host of ["127.0.0.1:4343", ...hosts]) assert.equal(await answers(hosts, { Host: host }), 200, host);
			// A rebinding name, the right address on another port, and any network address on a loopback-only server.
			for (const host of ["dragon.evil.example:4343", "100.64.0.7:9999", "100.64.0.9:4343"])
				assert.equal(await answers(hosts, { Host: host }), 421, host);
			assert.equal(await answers([], { Host: "100.64.0.7:4343" }), 421);
			// A page calls the address it was loaded from; another origin's page is refused on every address.
			assert.equal(await answers(hosts, { Host: "dragon:4343", Origin: "http://dragon:4343" }), 200);
			assert.equal(await answers(hosts, { Host: "dragon:4343", Origin: "http://127.0.0.1:4343" }), 401);
			assert.equal(await answers(hosts, { Host: "127.0.0.1:4343", Origin: "http://dragon:4343" }), 401);
			assert.equal(listenAddress("100.64.0.7"), "100.64.0.7");
			assert.equal(listenAddress("FD7A:115C:A1E0:0::7"), "fd7a:115c:a1e0::7");
			// Every spelling of a name, loopback, the wildcard, an IPv4-mapped address and a zoned one.
			for (const refused of [
				"dragon",
				"127.0.0.1",
				"0.0.0.0",
				"::",
				"::0",
				"::1",
				"0:0:0:0:0:0:0:1",
				"::ffff:10.0.0.1",
				"fe80::1%eth0",
			])
				assert.throws(() => listenAddress(refused), /--listen takes one IP address/);
		});
		test("meta authentication, Host, Origin, version, snapshots, and exhaustive route registration", async (t) => {
			const h = await harness({}, { lanes: false });
			t.after(h.close);
			const unauthorized = await h.app.request("http://127.0.0.1:4317/api/meta");
			assert.equal(unauthorized.status, 401);
			assert.match(unauthorized.headers.get("content-type") ?? "", /application\/problem\+json/);
			assert.ok(Value.Check(Problem, await unauthorized.json()));
			assert.equal((await h.request("/api/meta", { headers: { Host: "example.com" } })).status, 421);
			assert.equal((await h.request("/api/meta", { headers: { Origin: "https://example.com" } })).status, 401);
			assert.equal((await h.request("/api/meta?token=test-token", { headers: { Authorization: "" } })).status, 401);
			const response = await h.request("/api/meta");
			const meta = await response.json();
			assert.ok(Value.Check(Meta, meta));
			const pkg = JSON.parse(await readFile(new URL("../../../package.json", import.meta.url), "utf8"));
			assert.equal(meta.pancode, pkg.version);
			assert.equal(response.headers.get("X-Pancode-Epoch"), meta.epoch);
			assert.equal(response.headers.get("X-Pancode-Seq"), "0");
			const registered = h.app.routes.filter((route) =>
				Object.values(routes).some((entry) => entry.path === route.path && entry.method === route.method),
			);
			assert.deepEqual(
				registered.map((route) => `${route.method} ${route.path}`).sort(),
				Object.values(routes)
					.map((route) => `${route.method} ${route.path}`)
					.sort(),
			);
			assert.equal((await h.request("/api/missing")).status, 404);
			assert.equal((await h.request("/api/meta?unexpected=1")).status, 422);
		});
	});

	describe("HTTP programs", { concurrency: true }, () => {
		test("real domain workers: inventory, fabricated install over SSE, idempotency, cancel, removal", async (t) => {
			const h = await harness({}, { lanes: true });
			t.after(h.close);
			const list = await h.request("/api/programs");
			const tools = await list.json();
			assert.ok(Value.Check(Programs, tools));
			assert.deepEqual(
				tools.map((row) => row.id),
				PINNED_PROGRAMS.map((row) => row.id),
			);
			assert.ok(Number(list.headers.get("X-Pancode-Worker-Thread")) > 0);
			assert.equal(Number(list.headers.get("X-Pancode-Worker-Thread")), h.reads.threadId);
			assert.notEqual(h.reads.threadId, h.ops.threadId);
			const stream = await h.request("/api/events");
			const reader = stream.body?.getReader();
			assert.ok(reader);
			t.after(() => reader.cancel());
			const events: Event[] = [];
			let pending = "";
			const received = (async () => {
				const decoder = new TextDecoder();
				while (true) {
					const result = await reader.read();
					if (result.done) return;
					pending += decoder.decode(result.value, { stream: true });
					let end = pending.indexOf("\n\n");
					while (end >= 0) {
						const frame = pending.slice(0, end);
						pending = pending.slice(end + 2);
						const data = frame.split("\n").find((line) => line.startsWith("data: "));
						if (data) events.push(JSON.parse(data.slice(6)));
						end = pending.indexOf("\n\n");
					}
				}
			})();
			const first = await h.post("/api/programs/asciinema/install", { force: false }, "install-key");
			assert.equal(first.status, 202);
			const { operationId } = await json(first, Accepted);
			assert.deepEqual(await (await h.post("/api/programs/asciinema/install", { force: false }, "install-key")).json(), {
				operationId,
			});
			assert.equal((await h.post("/api/programs/asciinema/install", { force: true }, "install-key")).status, 409);
			const cancel = await h.post(`/api/operations/${operationId}/cancel`);
			assert.equal(cancel.status, 409);
			assert.equal((await json(cancel, Problem)).code, "unsupported");
			const record = await terminal(h.operations, operationId);
			assert.equal(record.status, "succeeded");
			assert.equal(record.cancellable, false);
			assert.ok(Value.Check(Operation, record));
			const snapshot = await h.request(`/api/operations/${operationId}`);
			assert.deepEqual(await snapshot.json(), record);
			assert.equal(Number(snapshot.headers.get("X-Pancode-Revision")), record.revision);
			await reader.cancel();
			await received;
			assert.ok(events.filter((event) => event.type === "operation.progress").length >= 2);
			const finished = events.find((event) => event.type === "operation.finished");
			assert.ok(finished?.type === "operation.finished");
			assert.deepEqual(finished.payload.operation, record);
			const installed = (await json(await h.request("/api/programs"), Programs)).find((row) => row.id === "asciinema");
			assert.equal(installed?.installed, true);
			assert.equal(installed?.resolution.source, "vendored");
			const file = join(
				h.home.path,
				"data/tools/asciinema",
				PINNED_PROGRAMS.find((row) => row.id === "asciinema")?.version ?? "",
				"asciinema",
			);
			assert.ok(existsSync(file));
			const removal = await h.post("/api/programs/asciinema/remove");
			assert.equal(removal.status, 202);
			assert.equal((await terminal(h.operations, (await json(removal, Accepted)).operationId)).status, "succeeded");
			assert.equal(existsSync(file), false);
			assert.equal((await h.post("/api/programs/unknown/install")).status, 404);
			assert.equal((await h.post("/api/programs/bad!/install")).status, 422);
			assert.equal((await h.post("/api/programs/%2e%2e/install")).status, 404);
			assert.equal((await h.post("/api/programs/asciinema/install", { force: "yes" })).status, 422);
			assert.equal((await h.post("/api/programs/asciinema/install", { extra: true })).status, 422);
			assert.equal(
				(
					await h.request("/api/programs/asciinema/install", {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: "{}",
					})
				).status,
				422,
			);
		});

		test("domain installation failure is a redacted terminal problem", async (t) => {
			const h = await harness({ failInstall: true });
			t.after(h.close);
			const { operationId } = await json(await h.post("/api/programs/asciinema/install"), Accepted);
			const record = await terminal(h.operations, operationId);
			assert.ok(record.status === "failed");
			assert.equal(record.problem.code, "operation_failed");
			assert.doesNotMatch(JSON.stringify(record), /private-stderr-sentinel|\n\s+at /);
		});

		test("production programStatuses and removeProgram execute in separate workers without fixture substitution", async (t) => {
			const h = await harness({ fixture: false }, { lanes: true });
			t.after(h.close);
			const response = await h.request("/api/programs");
			const rows = await json(response, Programs);
			assert.deepEqual(
				rows.map((row) => row.id),
				PINNED_PROGRAMS.map((pin) => pin.id),
			);
			assert.deepEqual(
				rows.map((row) => row.summary),
				PINNED_PROGRAMS.map((pin) => pin.summary),
			);
			assert.equal(Number(response.headers.get("X-Pancode-Worker-Thread")), h.reads.threadId);
			const accepted = await json(await h.post("/api/programs/asciinema/remove"), Accepted);
			assert.equal((await terminal(h.operations, accepted.operationId)).status, "succeeded");
			assert.ok((h.ops.threadId ?? 0) > 0);
			assert.notEqual(h.ops.threadId, h.reads.threadId);
		});

		test("removing the vendored copy preserves the compatible executable on the operator's PATH", async (t) => {
			const pathHome = await scratchHome();
			t.after(pathHome.close);
			const directory = join(pathHome.path, "path");
			await mkdir(directory);
			const executable = join(directory, "asciinema");
			const source = `#!/bin/sh\nprintf 'asciinema ${PINNED_PROGRAMS.find((row) => row.id === "asciinema")?.version}\\n'\n`;
			await writeFile(executable, source);
			await chmod(executable, 0o755);
			const h = await harness({}, { env: { PATH: directory }, lanes: true });
			t.after(h.close);
			const installed = await json(await h.post("/api/programs/asciinema/install"), Accepted);
			assert.equal((await terminal(h.operations, installed.operationId)).status, "succeeded");
			const before = (await json(await h.request("/api/programs"), Programs)).find((row) => row.id === "asciinema");
			assert.equal(before?.installed, true);
			assert.equal(before?.resolution.source, "path");
			assert.equal(before?.resolution.binaryPath, executable);
			const removed = await json(await h.post("/api/programs/asciinema/remove"), Accepted);
			assert.equal((await terminal(h.operations, removed.operationId)).status, "succeeded");
			const after = (await json(await h.request("/api/programs"), Programs)).find((row) => row.id === "asciinema");
			assert.equal(after?.installed, false);
			assert.equal(after?.resolution.source, "path");
			assert.equal(after?.resolution.binaryPath, executable);
			assert.equal(await readFile(executable, "utf8"), source);
		});
	});

	describe("HTTP traces and pagination", { concurrency: false }, () => {
		let h: Awaited<ReturnType<typeof harness>>;
		let state: string;

		before(async () => {
			h = await harness({}, { lanes: "reads", autoClose: false });
			state = join(h.home.path, "state");
		});

		after(async () => {
			await h.close();
		});

		const resetTraceState = async () => {
			await rm(join(state, "telemetry", "runs"), { recursive: true, force: true });
			await rm(join(state, "runs.json"), { force: true });
		};

		test("trace history lists run journals joined to the ledger, with read-model rows and the full record policy", async () => {
			assert.deepEqual(await json(await h.request("/api/traces/runs"), routes.traceRuns.response), {
				runs: [],
				nextCursor: null,
			});
			await traceFixture(state);
			const page = await json(await h.request("/api/traces/runs"), routes.traceRuns.response);
			assert.equal(page.runs.length, 12);
			assert.equal(page.runs[0]?.runId, "run-0000");
			const first = page.runs[0];
			assert.equal(first?.identity?.task, "Inspect fixture 0");
			assert.equal(first?.status, "success");
			assert.equal(first?.evidence.integrity.state, "verified");
			assert.equal(first?.evidence.sealed?.validationGrounding?.claimed, 2);
			assert.equal(page.runs.find((run) => run.runId === "run-0003")?.status, "running");
			assert.deepEqual(telemetryLies(page.runs.flatMap((run) => quantitiesOf(run.telemetry))), []);
			assert.ok(!JSON.stringify(page).includes("trace.sqlite"));
			const run = await json(await h.request("/api/traces/runs/run-0000"), routes.traceRun.response);
			assert.equal(run.telemetry.apiCalls.display, "1");
			assert.ok(Number.isFinite(Date.parse(run.writtenAt ?? "")));
			// A standalone run journal the ledger never held lists with its own row and an unknown status until it settles.
			mkdirSync(join(state, "telemetry", "runs", "standalone-1"));
			const standalone = await json(await h.request("/api/traces/runs/standalone-1"), routes.traceRun.response);
			assert.equal(standalone.identity, null);
			assert.equal(standalone.status, "unknown");
			assert.equal(standalone.writtenAt, null);
			assert.equal((await h.request("/api/traces/runs?status=unknown")).status, 200);
			const unknown = await json(await h.request("/api/traces/runs?status=unknown"), routes.traceRuns.response);
			assert.deepEqual(
				unknown.runs.map((row) => row.runId),
				["standalone-1"],
			);
			const brief = await json(await h.request("/api/traces/runs/run-0000/record"), routes.traceRunRecord.response);
			const full = await json(
				await h.request("/api/traces/runs/run-0000/record?include=full"),
				routes.traceRunRecord.response,
			);
			// A run's evidence comes through its seal check; the settled record leaves only when asked for (#434 §11.3).
			assert.equal(brief.record, null);
			assert.equal(brief.evidence.integrity.state, "verified");
			assert.equal(brief.evidence.sealed?.validationGrounding?.claimed, 2);
			assert.equal(full.record?.settled?.agentId, "coder");
			assert.equal(full.record?.seal?.status, "verified");
			// The assessment the run sealed with, read only under its verified seal (#434).
			assert.ok(brief.evidence.evidence?.assessedAt);
			assert.equal((await h.request("/api/traces/runs/missing")).status, 404);
			assert.equal((await h.post("/api/traces/runs")).status, 405);
			const head = await h.request("/api/traces/runs/run-0000", { method: "HEAD" });
			assert.equal(head.status, 200);
			assert.equal(await head.text(), "");
			for (const id of ["a%2Fb", "%2E%2E", "a%5Cb", "..%2Frun-0000", "session%3Aturn"]) {
				const response = await h.request(`/api/traces/runs/${id}/record`);
				assert.ok([404, 422].includes(response.status), `${id}: ${response.status}`);
			}
			const empty = await json(await h.request("/api/traces/runs/absent/record"), routes.traceRunRecord.response);
			assert.equal(empty.record, null);
			assert.equal(empty.evidence.record, "missing");
		});

		test("trace history refuses a bad cursor and an unreadable ledger, and re-reads a replaced one", async () => {
			await resetTraceState();
			assert.equal((await h.request("/api/traces/runs?cursor=e30")).status, 422);
			await traceFixture(state, 2);
			writeFileSync(join(state, "runs.json"), " ".repeat(8 * 1024 * 1024 + 1));
			assert.equal((await h.request("/api/traces/runs")).status, 503);
			writeFileSync(join(state, "runs.json"), "[]");
			const page = await json(await h.request("/api/traces/runs"), routes.traceRuns.response);
			assert.deepEqual(
				page.runs.map((run) => [run.runId, run.identity]),
				[
					["run-0000", null],
					["run-0001", null],
				],
			);
			assert.equal(page.runs[0]?.status, "success", "a ledger-less run reads its journal's settlement");
		});

		test("30 run journals paginate exactly once with stable write-time ties, filters, and strict cursors", async () => {
			await resetTraceState();
			// Six journals share each write time, so ties break by run id across page boundaries.
			await traceFixture(state, 30, (index) => Date.UTC(2026, 8, 11, 12) - Math.floor(index / 6) * 1000);
			const seen: string[] = [];
			let cursor: string | null = null,
				pages = 0;
			do {
				const response = await h.request(`/api/traces/runs?limit=7${cursor ? `&cursor=${cursor}` : ""}`);
				assert.equal(response.status, 200);
				const page = await json(response, routes.traceRuns.response);
				seen.push(...page.runs.map((run) => run.runId));
				cursor = page.nextCursor;
				pages++;
			} while (cursor && pages < 10);
			assert.equal(pages, 5);
			assert.equal(cursor, null);
			assert.equal(seen.length, 30);
			assert.equal(new Set(seen).size, 30);
			const index = (id: string) => Number(id.slice(4));
			const group = (id: string) => Math.floor(index(id) / 6);
			assert.deepEqual(
				seen,
				[...seen].sort((a, b) => group(a) - group(b) || index(b) - index(a)),
			);
			const running = await json(await h.request("/api/traces/runs?status=running&limit=50"), routes.traceRuns.response);
			assert.equal(running.runs.length, 9);
			assert.ok(running.runs.every((run) => run.status === "running" && run.identity?.status === "running"));
			for (const q of ["run-0029", "fixture-model", "coder", "Inspect fixture 29", "native"]) {
				const page = await json(await h.request(`/api/traces/runs?q=${encodeURIComponent(q)}`), routes.traceRuns.response);
				assert.ok(page.runs.length, q);
			}
			for (const query of [
				"cursor=bad",
				"cursor=e30",
				"limit=201",
				"limit=0",
				"limit=2.5",
				"source=dispatch",
				"status=bad",
				"q=x&q=y",
			])
				assert.equal((await h.request(`/api/traces/runs?${query}`)).status, 422, query);
		});
	});
});
