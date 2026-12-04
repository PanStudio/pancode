// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { doesNotMatch, match, ok, strictEqual, throws } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { readSettings, updateSettings } from "../../src/core/config.js";
import { machineFingerprintFromRaw } from "../../src/core/machine-id.js";
import { readPancodeVersion } from "../../src/core/package-root.js";
import { shellQuote } from "../../src/core/shell-quote.js";
import { telemetryHub } from "../../src/core/telemetry/hub.js";
import { pancodeStateDir } from "../../src/core/xdg.js";
import { resolveAttestedHost } from "../../src/domains/dispatch/attempt-spawn.js";
import { setupFleetHost } from "../../src/domains/dispatch/fleet-host-setup.js";
import {
	addFleetHost,
	inspectFleetHosts,
	rejectSameMachineHosts,
	removeFleetHost,
	testFleetHost,
} from "../../src/domains/dispatch/fleet-hosts.js";
import { sameFleetBuild } from "../../src/domains/dispatch/fleet-preflight.js";
import { verifyFleetProject } from "../../src/domains/dispatch/fleet-project-verification.js";
import { defaultRoutingIntent } from "../../src/domains/dispatch/routing-intent.js";
import { settleUnfinishedRun } from "../../src/domains/dispatch/run-settlement.js";
import { approvedIdentityForSpec } from "../../src/domains/dispatch/worker-protocol.js";
import { openAuthStorage } from "../../src/domains/providers/auth/index.js";
import { createFleetRegistry } from "../../src/domains/scheduling/cluster.js";
import { readSettledRun } from "../../src/domains/telemetry/index.js";
import { createProcessJournal } from "../../src/domains/telemetry/process-journal.js";
import { planRoute, planScope, readDispatchPlan } from "../../src/interactive/dispatch-plan-summary.js";
import {
	CONTROL_FRAME_PREFIX,
	parseControlFrame,
	WORKER_PROTOCOL_VERSION,
	type WorkerAttestation,
} from "../../src/lib/worker-wire/protocol.js";
import {
	WORKER_SPEC_HOOKLESS_VERSION,
	WORKER_SPEC_VERSION,
	WORKER_SPEC_VERSIONS,
} from "../../src/lib/worker-wire/spec-contract.js";
import { dispatchDetails, formatDispatchOutput } from "../../src/tools/dispatch-output.js";
import { makeDispatchBundle, observedReadEvents } from "../harness/dispatch.js";
import { dispatchStubContext } from "../harness/dispatch-stub-context.js";
import { fixtureEnvelope, fixtureReceiptDraft } from "../harness/receipt.js";
import { clearScratchPancodeHome, newScratchPancodeHome } from "../harness/scratch-env.js";

describe("fleet host management", () => {
	let scratch: string;
	beforeEach(async () => {
		scratch = await newScratchPancodeHome("pancode-fleet-hosts-");
	});
	afterEach(() => {
		clearScratchPancodeHome(scratch);
	});

	it("persists add/list/remove without claiming readiness", () => {
		addFleetHost({ id: "builder", host: "builder.invalid", maxWorkers: 1 });
		strictEqual(inspectFleetHosts()[0]?.readiness, "not checked");
		strictEqual(readSettings().fleet.hosts[0]?.host, "builder.invalid");
		throws(() => addFleetHost({ id: "builder", host: "other.invalid", maxWorkers: 1 }), /already exists/);
		removeFleetHost("builder");
		strictEqual(inspectFleetHosts().length, 0);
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

	it("refuses removing hosts referenced by profile pins", () => {
		addFleetHost({ id: "builder", host: "builder.invalid", maxWorkers: 1 });
		updateSettings((settings) => {
			settings.connections.push({ id: "test-target", runtime: "openai-compat", url: "http://localhost:8080" });
			settings.fleet.profiles.pinned = { host: "builder", connection: "test-target", model: null, thinkingLevel: "off" };
		});
		throws(() => removeFleetHost("builder"), /pinned by profiles/);
		strictEqual(readSettings().fleet.hosts.length, 1);
	});

	it("observes without admitting and records failures that revoke eligibility", async () => {
		addFleetHost({ id: "builder", host: "builder.invalid", maxWorkers: 1 });
		const ssh = join(scratch, "ssh");
		writeFileSync(
			ssh,
			`#!/bin/sh\nprintf '%s\\n' 'pancode-preflight/1' 'cwd=ok' 'pancode=${readPancodeVersion()}' 'workerSpecs=${WORKER_SPEC_VERSIONS.join(" ")}' 'state=ok'\n`,
		);
		chmodSync(ssh, 0o755);
		await testFleetHost("builder", process.cwd(), { sshBinary: ssh, connections: [], verifyProject: false });
		strictEqual(inspectFleetHosts()[0]?.readiness, "not checked");
		await testFleetHost("builder", process.cwd(), {
			sshBinary: ssh,
			connections: [],
			verifyProject: false,
			record: true,
		});
		strictEqual(inspectFleetHosts()[0]?.readiness, "ready for this project");
		writeFileSync(ssh, "#!/bin/sh\nexit 255\n");
		await testFleetHost("builder", process.cwd(), {
			sshBinary: ssh,
			connections: [],
			verifyProject: false,
			record: true,
		});
		strictEqual(inspectFleetHosts()[0]?.readiness, "needs attention");
	});

	it("refuses a second host entry for a machine another host already holds", async () => {
		addFleetHost({ id: "builder", host: "builder.invalid", maxWorkers: 1 });
		addFleetHost({ id: "builder-lan", host: "192.0.2.10", maxWorkers: 1 });
		const ssh = join(scratch, "ssh");
		writeFileSync(
			ssh,
			`#!/bin/sh\nprintf '%s\\n' 'pancode-preflight/1' 'cwd=ok' 'pancode=${readPancodeVersion()}' 'workerSpecs=${WORKER_SPEC_VERSIONS.join(" ")}' 'state=ok' 'machine=0123456789abcdef0123456789abcdef'\n`,
		);
		chmodSync(ssh, 0o755);
		const options = { sshBinary: ssh, targets: [], verifyProject: false } as const;
		// Checked together, as a doctor sweep does, before either holds a record: the first listed keeps the machine.
		const batch = [
			await testFleetHost("builder", process.cwd(), options),
			await testFleetHost("builder-lan", process.cwd(), options),
		];
		rejectSameMachineHosts(batch);
		strictEqual(batch[0]?.ok, true);
		strictEqual(batch[1]?.ok, false);
		strictEqual((await testFleetHost("builder", process.cwd(), { ...options, record: true })).ok, true);
		const twin = await testFleetHost("builder-lan", process.cwd(), { ...options, record: true });
		strictEqual(twin.ok, false);
		match(twin.detail ?? "", /same machine as host 'builder'/);
		strictEqual((await testFleetHost("builder", process.cwd(), { ...options, record: true })).ok, true);
	});

	it("setup refusing a twin machine does not keep the entry it just added", async () => {
		addFleetHost({ id: "builder", host: "builder.invalid", maxWorkers: 1 });
		const ssh = join(scratch, "ssh");
		writeFileSync(
			ssh,
			`#!/bin/sh\nprintf '%s\\n' 'pancode-preflight/1' 'cwd=ok' 'pancode=${readPancodeVersion()}' 'workerSpecs=${WORKER_SPEC_VERSIONS.join(" ")}' 'state=ok' 'machine=0123456789abcdef0123456789abcdef'\n`,
		);
		chmodSync(ssh, 0o755);
		await testFleetHost("builder", process.cwd(), {
			sshBinary: ssh,
			connections: [],
			verifyProject: false,
			record: true,
		});
		addFleetHost({ id: "builder-lan", host: "192.0.2.10", maxWorkers: 1 });
		const lines: string[] = [];
		const result = await setupFleetHost("builder-lan", {
			yes: false,
			added: true,
			sshBinary: ssh,
			write: (line) => lines.push(line),
		});
		strictEqual(result.outcome, "needs-attention");
		strictEqual(result.recorded, false);
		strictEqual(
			readSettings().fleet.hosts.some((host) => host.id === "builder-lan"),
			false,
		);
		match(lines.join("\n"), /Use host 'builder' for this machine/);
	});

	it("preflight probes a pinned target with the credential dispatch sends", {
		skip: process.platform === "win32",
	}, async () => {
		addFleetHost({ id: "builder", host: "builder.invalid", maxWorkers: 1 });
		updateSettings((settings) => {
			settings.connections.push({
				id: "named",
				runtime: "openai",
				url: "http://127.0.0.1:9/v1",
				auth: { apiKeyEnvVar: "PANCODE_FLEET_NAMED_TEST_KEY" },
			});
			settings.fleet.profiles.pinned = { host: "builder", connection: "named", model: null, thinkingLevel: "off" };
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
			await testFleetHost("builder", process.cwd(), { sshBinary: ssh, verifyProject: false });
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

	it("passes a host too old to report its worker spec versions as hook-free only", async () => {
		addFleetHost({ id: "builder", host: "builder.invalid", maxWorkers: 1 });
		const ssh = join(scratch, "ssh");
		// A build older than the spec report prints its version line for the probe.
		writeFileSync(
			ssh,
			`#!/bin/sh\nprintf '%s\\n' 'pancode-preflight/1' 'cwd=ok' 'pancode=${readPancodeVersion()}' 'workerSpecs=PanCode 0.6.2' 'state=ok'\n`,
		);
		chmodSync(ssh, 0o755);
		const record = await testFleetHost("builder", process.cwd(), {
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
				`version ${WORKER_SPEC_HOOKLESS_VERSION} only.*extension hooks \\(version ${WORKER_SPEC_VERSION}\\) will not run on this host`,
			),
		);
		strictEqual(inspectFleetHosts()[0]?.readiness, "ready for this project");
	});

	it("derives offline readiness from host.state_changed and clears it across processes on every channel success", async () => {
		addFleetHost({ id: "ws", host: "ws-ts", maxWorkers: 1 });
		const ssh = join(scratch, "ssh");
		writeFileSync(
			ssh,
			`#!/bin/sh\nprintf '%s\\n' 'pancode-preflight/1' 'cwd=ok' 'pancode=${readPancodeVersion()}' 'workerSpecs=${WORKER_SPEC_VERSIONS.join(" ")}' 'state=ok'\n`,
		);
		chmodSync(ssh, 0o755);
		await testFleetHost("ws", scratch, { sshBinary: ssh, connections: [], verifyProject: false, record: true });

		const pj = createProcessJournal(pancodeStateDir(), () => {});
		try {
			const emit = (change: { hostId: string; state: "online" | "offline"; reason: string | null }) => {
				telemetryHub().emit("host.state_changed", change);
			};
			const hosts = () => [{ id: "ws", host: "ws-ts", maxWorkers: 1 }];
			const processA = createFleetRegistry(hosts, { onStateChange: emit });
			const processB = createFleetRegistry(hosts, { onStateChange: emit });

			// B succeeds first, then A records 2 failures (offline), then B succeeds again -> clears offline.
			processB.recordChannelSuccess("ws");
			processA.recordChannelFailure("ws", "ssh_link");
			processA.recordChannelFailure("ws", "ssh_link");
			await pj.flush();
			strictEqual(inspectFleetHosts(scratch)[0]?.readiness, "offline");

			processB.recordChannelSuccess("ws");
			await pj.flush();
			strictEqual(inspectFleetHosts(scratch)[0]?.readiness, "ready for this project");
		} finally {
			await pj.close(0);
		}
	});

	it("clamps overlong hosts at parse and settle and checks machine-id fingerprints on SSH hosts only", () => {
		const recordedFp = machineFingerprintFromRaw("0123456789abcdef0123456789abcdef");
		ok(recordedFp !== null);
		const local = { id: "local", kind: "local" as const };
		strictEqual(
			resolveAttestedHost(local, { host: "laptop", machine: "fedcba9876543210" }, () => recordedFp),
			local,
		);
		strictEqual(
			resolveAttestedHost(
				{ id: "ws", kind: "ssh", host: "ws-ts" },
				{ host: "ubuntu", machine: recordedFp },
				() => recordedFp,
			).hostMismatch,
			undefined,
		);
		strictEqual(
			resolveAttestedHost(
				{ id: "ws", kind: "ssh", host: "ws-ts" },
				{ host: "ubuntu", machine: "fedcba9876543210" },
				() => recordedFp,
			).hostMismatch,
			true,
		);

		const settled = settleUnfinishedRun(
			{ ...fixtureEnvelope("clamp-1"), host: { id: "ws", kind: "ssh", host: "h".repeat(400), attestedHost: "ws-box" } },
			{
				terminal: { terminalReason: "completed" },
				outcome: "succeeded",
				detail: "ok",
				endedAt: new Date().toISOString(),
				processExitCode: 0,
			},
		);
		strictEqual(settled.facts.host?.host?.length, 256);

		const unknown = { known: false as const };
		const longHostFrame = parseControlFrame(
			`${CONTROL_FRAME_PREFIX}${JSON.stringify({
				kind: "announce",
				attestation: {
					protocolVersion: WORKER_PROTOCOL_VERSION,
					specVersion: WORKER_SPEC_VERSION,
					pid: 123,
					processGroupId: 123,
					host: "x".repeat(400),
					machine: "fedcba9876543210",
					settingsFingerprint: "0".repeat(64),
					specDigest: "1".repeat(64),
					runtimeId: "r",
					connectionId: "c",
					endpointIdentityHash: "2".repeat(64),
					wireModelId: "m",
					toolSignature: "3".repeat(64),
					resources: {
						labels: [],
						cpuCount: unknown,
						totalMemoryBytes: unknown,
						freeMemoryBytes: unknown,
						gpuCount: unknown,
						vramBytes: unknown,
						residentModels: unknown,
					},
				},
			})}`,
		);
		ok(longHostFrame.ok && longHostFrame.value.kind === "announce");
		strictEqual(longHostFrame.value.attestation.host.length, 256);
		strictEqual(longHostFrame.value.attestation.machine, "fedcba9876543210");
	});

	it("persists attested host and boolean machine-id mismatch through onAnnounce dispatch wiring", async () => {
		const project = join(scratch, "repo");
		mkdirSync(project, { recursive: true });
		writeFileSync(join(project, "a.txt"), "ok\n");
		for (const args of [
			["init", "-q", "-b", "main"],
			["add", "a.txt"],
			["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"],
		])
			spawnSync("git", args, { cwd: project });
		addFleetHost({ id: "ws", host: "ws-ts", maxWorkers: 1 });
		const ssh = join(scratch, "ssh");
		writeFileSync(
			ssh,
			`#!/bin/sh\ncase "$*" in *pancode-preflight*) printf '%s\\n' 'pancode-preflight/1' 'cwd=ok' 'pancode=${readPancodeVersion()}' 'workerSpecs=${WORKER_SPEC_VERSIONS.join(" ")}' 'state=ok' 'machine=0123456789abcdef0123456789abcdef'; exit 0;; esac\nwhile [ "$#" -gt 1 ]; do shift; done\nexec /bin/sh -c "$1"\n`,
		);
		chmodSync(ssh, 0o755);
		const originalPath = process.env.PATH;
		process.env.PATH = `${scratch}:${originalPath}`;
		try {
			await testFleetHost("ws", project, { sshBinary: ssh, connections: [], verifyProject: true, record: true });
			const unknown = { known: false as const };
			const wsHost = { id: "ws", kind: "ssh" as const, host: "ws-ts" };
			const wsSandbox = {
				available: true,
				backend: "bwrap" as const,
				executable: "/usr/bin/bwrap",
				reason: null,
				network: null,
			};
			const bundle = makeDispatchBundle(dispatchStubContext({ settings: readSettings() }), {
				previewHost: () => ({ host: wsHost, sandbox: wsSandbox }),
				resolveHost: () => ({
					host: wsHost,
					sandbox: wsSandbox,
					spawn: (spec, opts) => {
						opts?.onAnnounce?.({
							...approvedIdentityForSpec(spec),
							protocolVersion: WORKER_PROTOCOL_VERSION,
							pid: 4242,
							processGroupId: 4242,
							host: "wrong-box",
							machine: "fedcba9876543210",
							resources: {
								labels: [],
								cpuCount: unknown,
								totalMemoryBytes: unknown,
								freeMemoryBytes: unknown,
								gpuCount: unknown,
								vramBytes: unknown,
								residentModels: unknown,
							},
						} as WorkerAttestation);
						return {
							pid: 4242,
							heartbeatAt: { current: Date.now(), monotonic: 0 },
							promise: Promise.resolve({ exitCode: 0, signal: null }),
							abort: () => {},
							events: (async function* () {
								yield* observedReadEvents();
								yield {
									type: "message_end",
									message: {
										role: "assistant",
										stopReason: "stop",
										content: JSON.stringify({ confirmedFacts: [], missingEvidence: [], nextInspections: [] }),
									},
								};
							})(),
						};
					},
				}),
			});
			await bundle.extension.start();
			try {
				const run = await bundle.contract.dispatch({
					agentId: "scout",
					task: "check",
					cwd: project,
					executionRole: "explorer",
					requestOrigin: "internal",
					resultContractOverride: { kind: "provenance-report" },
				});
				const receipt = await run.finalPromise;
				strictEqual(receipt.host?.attestedHost, "wrong-box");
				strictEqual(receipt.host?.hostMismatch, true);
				const settled = readSettledRun(pancodeStateDir(), run.runId);
				strictEqual(settled?.settled.host?.attestedHost, "wrong-box");
				strictEqual(settled?.settled.host?.hostMismatch, true);
			} finally {
				await bundle.extension.stop?.();
			}
		} finally {
			process.env.PATH = originalPath;
		}
	});

	it("omits host suffix for local dispatch output, names attested/configured host for SSH, and avoids duplicate card host", () => {
		const summary = { count: 0, types: [], lastAssistantText: "done", terminalAttemptRunId: "r1" };
		const localEnv = { ...fixtureEnvelope("r-local"), host: { id: "local", kind: "local" as const } };
		const localReceipt = {
			...fixtureReceiptDraft(localEnv),
			routingIntent: defaultRoutingIntent({}),
			digest: "0".repeat(64),
			host: localEnv.host,
		};
		const localOut = formatDispatchOutput("parallel", [{ receipt: localReceipt, summary, readOnly: true }], 10_000);
		doesNotMatch(localOut, /\bhost=/);

		const reroutes = [{ attempt: 1, fromHost: "ws", toHost: "backup", reason: "host-channel" }];
		const sshHost = {
			id: "backup",
			kind: "ssh" as const,
			host: "backup-ts",
			attestedHost: "workstation",
			hostMismatch: true,
		};
		const sshReceipt = { ...localReceipt, runId: "r-ssh", host: sshHost, reroutes };
		const sshOut = formatDispatchOutput("parallel", [{ receipt: sshReceipt, summary, readOnly: true }], 10_000);
		match(sshOut, /host=backup\(attested=workstation\)/);
		match(sshOut, /host_mismatch="attested machine differs from preflight record"/);
		match(sshOut, /rerouted=ws->backup/);
		const details = dispatchDetails(
			{ dispatch: { getRun: () => null }, getAgentSpecs: () => [] } as unknown as Parameters<typeof dispatchDetails>[0],
			"parallel",
			[{ receipt: sshReceipt, summary, readOnly: true }],
		);
		const detailRuns = details.runs as Array<{
			host?: { attestedHost?: string };
			reroutes?: Array<{ fromHost: string }>;
		}>;
		strictEqual(detailRuns[0]?.host?.attestedHost, "workstation");
		strictEqual(detailRuns[0]?.reroutes?.[0]?.fromHost, "ws");

		const plan = readDispatchPlan(
			[
				"dispatch plan: topology=parallel tasks=2",
				'  1. role=task#1 agent=coder connection=copilot model=claude-haiku-5.5 host=ws kind=ssh sshHost=ws-ts task_preview="a"',
				"    writes: workspace",
				'  2. role=task#2 agent=coder connection=copilot model=claude-haiku-5.5 host=dragon-ts kind=ssh sshHost=dragon-ts task_preview="b"',
				"    writes: workspace",
			].join("\n"),
		);
		ok(plan !== null && plan.members[0] !== undefined && plan.members[1] !== undefined);
		match(planRoute(plan.members[0]), /host ws \(ws-ts\)/);
		match(planRoute(plan.members[1]), /host dragon-ts$/);
		match(planScope(plan, scratch).text, /2 routes/);
	});
});
