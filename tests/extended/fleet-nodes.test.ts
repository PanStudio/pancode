// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { match, ok, strictEqual, throws } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { readSettings, updateSettings } from "../../src/core/config.js";
import { readPancodeVersion } from "../../src/core/package-root.js";
import { shellQuote } from "../../src/core/shell-quote.js";
import { validPayload } from "../../src/core/telemetry/events.js";
import { pancodeStateDir } from "../../src/core/xdg.js";
import { mergeAttestedNodeHost } from "../../src/domains/dispatch/attempt-spawn.js";
import { setupFleetNode } from "../../src/domains/dispatch/fleet-node-setup.js";
import {
	addFleetNode,
	inspectFleetNodes,
	rejectSameMachineNodes,
	removeFleetNode,
	testFleetNode,
} from "../../src/domains/dispatch/fleet-nodes.js";
import { sameFleetBuild } from "../../src/domains/dispatch/fleet-preflight.js";
import { verifyFleetProject } from "../../src/domains/dispatch/fleet-project-verification.js";
import { defaultRoutingIntent } from "../../src/domains/dispatch/routing-intent.js";
import { settleUnfinishedRun } from "../../src/domains/dispatch/run-settlement.js";
import { openRunTelemetry } from "../../src/domains/dispatch/run-telemetry.js";
import { openRunRegistry } from "../../src/domains/dispatch/state.js";
import { openAuthStorage } from "../../src/domains/providers/auth/index.js";
import { createFleetRegistry, type FleetNodeStateChange } from "../../src/domains/scheduling/cluster.js";
import { readSettledRun, telemetryRunDirectory } from "../../src/domains/telemetry/index.js";
import { planRoute, planScope, readDispatchPlan } from "../../src/interactive/dispatch-plan-summary.js";
import {
	WORKER_SPEC_HOOKLESS_VERSION,
	WORKER_SPEC_VERSION,
	WORKER_SPEC_VERSIONS,
} from "../../src/lib/worker-wire/spec-contract.js";
import { dispatchDetails, formatDispatchOutput } from "../../src/tools/dispatch-output.js";
import { fixtureEnvelope, fixtureReceiptDraft } from "../harness/receipt.js";
import { clearScratchPancodeHome, newScratchPancodeHome } from "../harness/scratch-env.js";

describe("fleet node management", () => {
	let scratch: string;
	beforeEach(async () => {
		scratch = await newScratchPancodeHome("pancode-fleet-nodes-");
	});
	afterEach(() => {
		clearScratchPancodeHome(scratch);
	});

	it("persists add/list/remove without claiming readiness", () => {
		addFleetNode({ id: "builder", host: "builder.invalid", maxWorkers: 1 });
		strictEqual(inspectFleetNodes()[0]?.readiness, "not checked");
		strictEqual(readSettings().fleet.nodes[0]?.host, "builder.invalid");
		throws(() => addFleetNode({ id: "builder", host: "other.invalid", maxWorkers: 1 }), /already exists/);
		removeFleetNode("builder");
		strictEqual(inspectFleetNodes().length, 0);
	});

	it("remote Git verification never executes configured fsmonitor", {
		skip: process.platform === "win32",
	}, async () => {
		const project = join(scratch, "project");
		mkdirSync(project);
		spawnSync("git", ["init", "-q", project]);
		spawnSync("git", [
			"-C",
			project,
			"-c",
			"user.name=Review",
			"-c",
			"user.email=review@example.invalid",
			"commit",
			"--allow-empty",
			"-qm",
			"base",
		]);
		const marker = join(scratch, "fsmonitor-ran");
		const monitor = join(scratch, "monitor");
		writeFileSync(monitor, `#!/bin/sh\nprintf ran > ${shellQuote(marker)}\n`);
		chmodSync(monitor, 0o755);
		const ssh = join(scratch, "ssh");
		const originalPath = process.env.PATH;
		try {
			process.env.PATH = `${scratch}:${originalPath}`;
			for (const key of ["core.fsmonitor", "filter.review.clean", "filter.review.process"]) {
				rmSync(marker, { force: true });
				writeFileSync(
					ssh,
					`#!/bin/sh\nfor command do :; done\nexport GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=${shellQuote(key)} GIT_CONFIG_VALUE_0=${shellQuote(monitor)}\nexec /bin/sh -c "$command"\n`,
				);
				chmodSync(ssh, 0o755);
				const result = await verifyFleetProject({ id: "fake", host: "fake.invalid" }, project);
				strictEqual(existsSync(marker), false, key);
				strictEqual(result.kind, key === "core.fsmonitor" ? "independent" : "unverified", result.reason ?? key);
			}
		} finally {
			process.env.PATH = originalPath;
		}
	});

	it("read-only project verification never creates a shared-storage challenge", {
		skip: process.platform === "win32",
	}, async () => {
		const project = join(scratch, "project");
		mkdirSync(project);
		const observed = join(scratch, "observed");
		const ssh = join(scratch, "ssh");
		writeFileSync(
			ssh,
			`#!/bin/sh\nfind ${shellQuote(project)} -name '.pancode-fleet-probe-*' > ${shellQuote(observed)}\nprintf 'shared=no\\n'\n`,
		);
		chmodSync(ssh, 0o755);
		const originalPath = process.env.PATH;
		try {
			process.env.PATH = `${scratch}:${originalPath}`;
			await verifyFleetProject({ id: "fake", host: "fake.invalid" }, project, true, true);
			strictEqual(readFileSync(observed, "utf8"), "");
		} finally {
			process.env.PATH = originalPath;
		}
	});

	it("refuses removing nodes referenced by profile pins", () => {
		addFleetNode({ id: "builder", host: "builder.invalid", maxWorkers: 1 });
		updateSettings((settings) => {
			settings.connections.push({ id: "test-target", runtime: "openai-compat", url: "http://localhost:8080" });
			settings.fleet.profiles.pinned = { node: "builder", connection: "test-target", model: null, thinkingLevel: "off" };
		});
		throws(() => removeFleetNode("builder"), /pinned by profiles/);
		strictEqual(readSettings().fleet.nodes.length, 1);
	});

	it("observes without admitting and records failures that revoke eligibility", async () => {
		addFleetNode({ id: "builder", host: "builder.invalid", maxWorkers: 1 });
		const ssh = join(scratch, "ssh");
		writeFileSync(
			ssh,
			`#!/bin/sh\nprintf '%s\\n' 'pancode-preflight/1' 'cwd=ok' 'pancode=${readPancodeVersion()}' 'workerSpecs=${WORKER_SPEC_VERSIONS.join(" ")}' 'state=ok'\n`,
		);
		chmodSync(ssh, 0o755);
		await testFleetNode("builder", process.cwd(), { sshBinary: ssh, connections: [], verifyProject: false });
		strictEqual(inspectFleetNodes()[0]?.readiness, "not checked");
		await testFleetNode("builder", process.cwd(), {
			sshBinary: ssh,
			connections: [],
			verifyProject: false,
			record: true,
		});
		strictEqual(inspectFleetNodes()[0]?.readiness, "ready for this project");
		writeFileSync(ssh, "#!/bin/sh\nexit 255\n");
		await testFleetNode("builder", process.cwd(), {
			sshBinary: ssh,
			connections: [],
			verifyProject: false,
			record: true,
		});
		strictEqual(inspectFleetNodes()[0]?.readiness, "needs attention");
	});

	it("refuses a second node entry for a machine another node already holds", async () => {
		addFleetNode({ id: "builder", host: "builder.invalid", maxWorkers: 1 });
		addFleetNode({ id: "builder-lan", host: "192.0.2.10", maxWorkers: 1 });
		const ssh = join(scratch, "ssh");
		writeFileSync(
			ssh,
			`#!/bin/sh\nprintf '%s\\n' 'pancode-preflight/1' 'cwd=ok' 'pancode=${readPancodeVersion()}' 'workerSpecs=${WORKER_SPEC_VERSIONS.join(" ")}' 'state=ok' 'machine=0123456789abcdef0123456789abcdef'\n`,
		);
		chmodSync(ssh, 0o755);
		const options = { sshBinary: ssh, targets: [], verifyProject: false } as const;
		// Checked together, as a doctor sweep does, before either holds a record: the first listed keeps the machine.
		const batch = [
			await testFleetNode("builder", process.cwd(), options),
			await testFleetNode("builder-lan", process.cwd(), options),
		];
		rejectSameMachineNodes(batch);
		strictEqual(batch[0]?.ok, true);
		strictEqual(batch[1]?.ok, false);
		strictEqual((await testFleetNode("builder", process.cwd(), { ...options, record: true })).ok, true);
		const twin = await testFleetNode("builder-lan", process.cwd(), { ...options, record: true });
		strictEqual(twin.ok, false);
		match(twin.detail ?? "", /same machine as node 'builder'/);
		strictEqual((await testFleetNode("builder", process.cwd(), { ...options, record: true })).ok, true);
	});

	it("setup refusing a twin machine does not keep the entry it just added", async () => {
		addFleetNode({ id: "builder", host: "builder.invalid", maxWorkers: 1 });
		const ssh = join(scratch, "ssh");
		writeFileSync(
			ssh,
			`#!/bin/sh\nprintf '%s\\n' 'pancode-preflight/1' 'cwd=ok' 'pancode=${readPancodeVersion()}' 'workerSpecs=${WORKER_SPEC_VERSIONS.join(" ")}' 'state=ok' 'machine=0123456789abcdef0123456789abcdef'\n`,
		);
		chmodSync(ssh, 0o755);
		await testFleetNode("builder", process.cwd(), {
			sshBinary: ssh,
			connections: [],
			verifyProject: false,
			record: true,
		});
		addFleetNode({ id: "builder-lan", host: "192.0.2.10", maxWorkers: 1 });
		const lines: string[] = [];
		const result = await setupFleetNode("builder-lan", {
			yes: false,
			added: true,
			sshBinary: ssh,
			write: (line) => lines.push(line),
		});
		strictEqual(result.outcome, "needs-attention");
		strictEqual(result.recorded, false);
		strictEqual(
			readSettings().fleet.nodes.some((node) => node.id === "builder-lan"),
			false,
		);
		match(lines.join("\n"), /Use node 'builder' for this machine/);
	});

	it("preflight probes a pinned target with the credential dispatch sends", {
		skip: process.platform === "win32",
	}, async () => {
		addFleetNode({ id: "builder", host: "builder.invalid", maxWorkers: 1 });
		updateSettings((settings) => {
			settings.connections.push({
				id: "named",
				runtime: "openai",
				url: "http://127.0.0.1:9/v1",
				auth: { apiKeyEnvVar: "PANCODE_FLEET_NAMED_TEST_KEY" },
			});
			settings.fleet.profiles.pinned = { node: "builder", connection: "named", model: null, thinkingLevel: "off" };
		});
		openAuthStorage().setApiKey("openai", "stored-runtime-key");
		const observed = join(scratch, "connections.json");
		const ssh = join(scratch, "ssh");
		writeFileSync(
			ssh,
			`#!/bin/sh\ncase "$*" in *pancode-connections*) cat > ${shellQuote(observed)}; exit 0;; esac\nprintf '%s\\n' 'pancode-preflight/1' 'cwd=ok' 'pancode=${readPancodeVersion()}' 'workerSpecs=${WORKER_SPEC_VERSIONS.join(" ")}' 'state=ok'\n`,
		);
		chmodSync(ssh, 0o755);
		process.env.PANCODE_FLEET_NAMED_TEST_KEY = "named-variable-key";
		try {
			await testFleetNode("builder", process.cwd(), { sshBinary: ssh, verifyProject: false });
		} finally {
			delete process.env.PANCODE_FLEET_NAMED_TEST_KEY;
		}
		const sent = JSON.parse(readFileSync(observed, "utf8")) as Array<{ id: string; headers?: Record<string, string> }>;
		strictEqual(
			sent.find((connection) => connection.id === "named")?.headers?.authorization,
			"Bearer named-variable-key",
		);
	});

	it("tells builds of one -dev version apart by clean commit or build id", () => {
		const build = (id: string | null, commit: string | null, dirty = false) => ({ id, commit, dirty });
		strictEqual(sameFleetBuild(build("a", "abc1234", true), build("a", "abc1234", true)), true);
		strictEqual(sameFleetBuild(build("a", "abc1234"), build("b", "abc1234")), true);
		strictEqual(sameFleetBuild(build("a", "abc1234", true), build("b", "abc1234", true)), false);
		strictEqual(sameFleetBuild(build(null, "abc1234"), build(null, "def5678")), false);
		ok(sameFleetBuild(build(null, "abc1234", true), build(null, "abc1234", true)) === null);
	});

	it("passes a node too old to report its worker spec versions as hook-free only", async () => {
		addFleetNode({ id: "builder", host: "builder.invalid", maxWorkers: 1 });
		const ssh = join(scratch, "ssh");
		// A build older than the spec report prints its version line for the probe.
		writeFileSync(
			ssh,
			`#!/bin/sh\nprintf '%s\\n' 'pancode-preflight/1' 'cwd=ok' 'pancode=${readPancodeVersion()}' 'workerSpecs=PanCode 0.6.2' 'state=ok'\n`,
		);
		chmodSync(ssh, 0o755);
		const record = await testFleetNode("builder", process.cwd(), {
			sshBinary: ssh,
			connections: [],
			verifyProject: false,
			record: true,
		});
		strictEqual(record.ok, true, record.detail ?? "");
		strictEqual(record.remoteWorkerSpecs, null);
		match(
			record.note ?? "",
			new RegExp(
				`version ${WORKER_SPEC_HOOKLESS_VERSION} only.*extension hooks \\(version ${WORKER_SPEC_VERSION}\\) will not run on this node`,
			),
		);
		strictEqual(inspectFleetNodes()[0]?.readiness, "ready for this project");
	});

	it("exposes attested node host, reroutes, approval card node, node telemetry events and offline readiness", async () => {
		// 5a: attested host persisted and loopback mismatch flagged on SSH nodes (aliases stay unflagged).
		const okAlias = mergeAttestedNodeHost({ id: "ws", kind: "ssh", host: "ws-ts" }, "workstation", "laptop");
		strictEqual(okAlias.attestedHost, "workstation");
		strictEqual(okAlias.hostMismatch, undefined);
		const loopbackMismatch = mergeAttestedNodeHost({ id: "ws", kind: "ssh", host: "ws.invalid" }, "laptop", "laptop");
		strictEqual(loopbackMismatch.attestedHost, "laptop");
		match(loopbackMismatch.hostMismatch ?? "", /attested local host 'laptop'/);

		// 5b + 5c: run.settled keeps host/attestedHost/reroutes; dispatch tool output and details surface them.
		const reroutes = [{ attempt: 1, fromNode: "ws", toNode: "local", reason: "node-channel" }];
		const envRow = { ...fixtureEnvelope("node-vis-1"), node: okAlias, reroutes };
		const settled = settleUnfinishedRun(envRow, {
			terminal: { terminalReason: "completed" },
			outcome: "succeeded",
			detail: "ok",
			endedAt: new Date().toISOString(),
			processExitCode: 0,
		});
		strictEqual(settled.facts.node?.host, "ws-ts");
		strictEqual(settled.facts.node?.attestedHost, "workstation");
		strictEqual(settled.facts.reroutes?.length, 1);
		const journal = await openRunTelemetry(
			{ sessionId: null, runId: envRow.id, agent: { role: "worker", id: envRow.id } },
			telemetryRunDirectory(pancodeStateDir(), envRow.id),
		);
		await journal.settle(settled);
		await journal.close();
		const readBack = readSettledRun(pancodeStateDir(), envRow.id);
		strictEqual(readBack?.settled.node?.host, "ws-ts");
		strictEqual(readBack?.settled.node?.attestedHost, "workstation");
		strictEqual(readBack?.settled.reroutes?.[0]?.fromNode, "ws");

		const receipt = {
			...fixtureReceiptDraft(envRow),
			routingIntent: defaultRoutingIntent({}),
			digest: "0".repeat(64),
			node: okAlias,
			reroutes,
		};
		const summary = {
			count: 0,
			types: [],
			lastAssistantText: "done",
			terminalAttemptRunId: receipt.runId,
		};
		const text = formatDispatchOutput("parallel", [{ receipt, summary, readOnly: true }], 10_000);
		match(text, /node=ws\(workstation\)/);
		match(text, /rerouted=ws->local/);
		const details = dispatchDetails(
			{ dispatch: { getRun: () => null }, getAgentSpecs: () => [] } as unknown as Parameters<typeof dispatchDetails>[0],
			"parallel",
			[{ receipt, summary, readOnly: true }],
		);
		const detailRuns = details.runs as Array<{
			node?: { attestedHost?: string };
			reroutes?: Array<{ fromNode: string }>;
		}>;
		strictEqual(detailRuns[0]?.node?.attestedHost, "workstation");
		strictEqual(detailRuns[0]?.reroutes?.[0]?.fromNode, "ws");

		// 5d: approval card summary parses node/host and renders it on the card face route.
		const plan = readDispatchPlan(
			[
				"dispatch plan: topology=parallel tasks=1",
				'  1. role=task#1 agent=coder connection=copilot model=claude-haiku-5.5 node=ws kind=ssh host=ws-ts task_preview="check"',
				"    writes: workspace",
			].join("\n"),
		);
		ok(plan !== null);
		const member = plan.members[0];
		ok(member !== undefined);
		strictEqual(member.node, "ws");
		strictEqual(member.nodeHost, "ws-ts");
		match(planRoute(member), /node ws \(ws-ts\)/);
		match(planScope(plan, scratch).text, /node ws \(ws-ts\)/);

		// 5e: cluster emits online/offline state changes, and inspectFleetNodes marks repeated channel failures offline.
		const changes: FleetNodeStateChange[] = [];
		const registry = createFleetRegistry(() => [{ id: "ws", host: "ws-ts", maxWorkers: 1 }], {
			onStateChange: (change) => changes.push(change),
		});
		registry.recordChannelFailure("ws", "ssh_link");
		registry.recordChannelFailure("ws", "ssh_link");
		registry.recordChannelSuccess("ws");
		strictEqual(changes.length, 2);
		const firstChange = changes[0];
		ok(firstChange !== undefined);
		strictEqual(firstChange.state, "offline");
		strictEqual(changes[1]?.state, "online");
		ok(validPayload("node.state_changed", firstChange));
		ok(
			validPayload("run.heartbeat_changed", {
				runId: "node-vis-1",
				nodeId: "ws",
				status: "stale",
				heartbeatAt: new Date().toISOString(),
			}),
		);

		addFleetNode({ id: "ws", host: "ws-ts", maxWorkers: 1 });
		const ledger = openRunRegistry({ maxRuns: 10 });
		for (let i = 0; i < 2; i += 1) {
			const row = ledger.create({
				agentId: "coder",
				executionRole: "builder",
				task: `fail-${i}`,
				connectionId: "c",
				wireModelId: "m",
				runtimeId: "r",
				runtimeKind: "http",
				sessionId: null,
				cwd: scratch,
			});
			ledger.update(row.id, {
				status: "dead",
				outcome: "stalled",
				endedAt: new Date(Date.now() + i * 1000).toISOString(),
				node: { id: "ws", kind: "ssh", host: "ws-ts" },
			});
		}
		await ledger.persist();
		const inspected = inspectFleetNodes(scratch).find((item) => item.node.id === "ws");
		strictEqual(inspected?.readiness, "offline");
		strictEqual(inspected?.activeWorkers, 0);
	});
});
