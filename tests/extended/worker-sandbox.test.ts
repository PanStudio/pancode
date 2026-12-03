// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert, { deepEqual, equal, match, ok, rejects, throws } from "node:assert/strict";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import http, { createServer as createHttpServer } from "node:http";
import { type AddressInfo, connect, createServer, type Server } from "node:net";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { after, afterEach, describe, it, test } from "node:test";
import { runBashCommand } from "../../src/core/bash-exec.js";
import { codexAccountScope } from "../../src/core/codex-account.js";
import { readSettings } from "../../src/core/config.js";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import { isSameOrDescendant } from "../../src/core/path-containment.js";
import { runCommandVector } from "../../src/core/safe-exec.js";
import {
	prewarmSandboxAvailability,
	probedSandboxAvailability,
	probedSandboxBackend,
	sandboxAvailability,
	sandboxNetworkIsolation,
} from "../../src/core/sandbox/availability.js";
import { buildBwrapInvocation } from "../../src/core/sandbox/bwrap.js";
import { egressResultNote } from "../../src/core/sandbox/egress/bridge.js";
import { createModelRoute, type ModelRoute, modelRouteSurrogate } from "../../src/core/sandbox/egress/model-route.js";
import { requestModelRouteRefresh } from "../../src/core/sandbox/egress/model-route-client.js";
import {
	egressGrants,
	egressPresetForOrigin,
	egressPresetOrigins,
	egressRefusalHint,
	isDeniedEgressAddress,
	redactedUpstreamProxy,
	upstreamProxyProblem,
} from "../../src/core/sandbox/egress/policy.js";
import { createEgressProxy, type EgressReceipt } from "../../src/core/sandbox/egress/proxy.js";
import { EGRESS_UNGRANTED } from "../../src/core/sandbox/egress/setup.js";
import { planHomeReads } from "../../src/core/sandbox/home-reads.js";
import { notConfinedLabel, sandboxedLabel, uncontainedLabel } from "../../src/core/sandbox/host-launch.js";
import {
	collectHostLaunches,
	seamLaunchLabel,
	seamOrHostLaunch,
	settleHostLaunch,
} from "../../src/core/sandbox/host-launch-record.js";
import {
	emptySandboxLaunchTally,
	launchFacts,
	recordUncontainedShell,
	type SandboxLaunchFacts,
	sandboxLaunch,
	sandboxLaunchRecord,
	tallySandboxLaunch,
} from "../../src/core/sandbox/launch-record.js";
import {
	confinedIntegrationPolicy,
	documentReaderLaunch,
	mainLaunchEgress,
	mainSandboxPolicy,
	optInLaunch,
	planMainSandboxSpawn,
} from "../../src/core/sandbox/main-session.js";
import { buildSeatbeltInvocation } from "../../src/core/sandbox/seatbelt.js";
import { invalidateWorkspaceSecretScans } from "../../src/core/sandbox/secret-files.js";
import {
	type HomeReadList,
	WORKER_SANDBOX_SPEC_VERSION,
	type WorkerSandboxSpec,
} from "../../src/core/sandbox/types.js";
import {
	isolatedChildPolicy,
	planIsolatedWorkerLaunch,
	serveIsolatedWorker,
} from "../../src/core/sandbox/worker-isolation.js";
import { resolveWorkerSandboxSpec } from "../../src/core/sandbox/worker-policy.js";
import {
	composeWorkerSandboxInvocation,
	configureWorkerProcessSandbox,
	planSandboxedSpawn,
	workerSpawnMasks,
} from "../../src/core/sandbox/worker-process.js";
import { settingsChangeKind } from "../../src/core/settings-change-kind.js";
import { formatControlValue, hasRedactedControlCredentials } from "../../src/core/settings-controls.js";
import { layeredConfineList, readLayeredSettings } from "../../src/core/settings-layers.js";
import type { TelemetryContext } from "../../src/core/telemetry/context.js";
import { attachJournalRoute, telemetryContexts } from "../../src/core/telemetry/hub.js";
import { type ToolName, ToolNames } from "../../src/core/tool-names.js";
import { captureProjectSurface, recordProjectSurfaceTrust } from "../../src/core/workspace-trust.js";
import { pancodeConfigPath } from "../../src/core/xdg.js";
import { resolveWorkerEnvelope } from "../../src/domains/dispatch/envelope.js";
import { workerIsolationRefusal } from "../../src/domains/dispatch/model-route-binding.js";
import type { SpawnedWorker, SpawnOptions } from "../../src/domains/dispatch/worker-spawn.js";
import { workerSandboxForAsync } from "../../src/domains/dispatch/worker-spec.js";
import type { ProvidersContract, RuntimeDescriptor } from "../../src/domains/providers/index.js";
import { EMPTY_CAPABILITIES } from "../../src/domains/providers/index.js";
import type { ConnectionDescriptor } from "../../src/domains/providers/types/connection-descriptor.js";
import { parseWorkerSpec } from "../../src/lib/worker-wire/spec-contract.js";
import { createTaskWorktree } from "../../src/tools/task-worktree.js";
import { fetchWebUrl, routeWebFetchThroughHost } from "../../src/tools/web-fetch-network.js";
import { makeDispatchBundle } from "../harness/dispatch.js";
import { dispatchStubContext } from "../harness/dispatch-stub-context.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";

// A scratch PanCode home for the whole file, holding the desktop app's launch token.
const pancodeHome = await isolatePancodeEnv("pancode-worker-sandbox-' ; ");
after(() => pancodeHome.restore());
const appToken = join(pancodeHome.dir, "state", "gui", "background", "server.json");
mkdirSync(join(appToken, ".."), { recursive: true });
writeFileSync(appToken, '{"port":1,"token":"GUI_LAUNCH_TOKEN"}\n', { mode: 0o600 });

function run(file: string, args: string[]): Promise<{ code: number | null; output: string }> {
	return new Promise((resolve) => {
		execFile(file, args, { timeout: 20_000 }, (error, stdout, stderr) => {
			const code = error === null ? 0 : typeof error.code === "number" ? error.code : null;
			resolve({ code, output: `${stdout}${stderr}` });
		});
	});
}

type EnvelopeInput = Parameters<typeof resolveWorkerEnvelope>[0];

function envelopeOf(tools: ToolName[], overrides: Partial<EnvelopeInput> = {}) {
	return resolveWorkerEnvelope({
		role: "builder",
		capabilityClass: "workspace-edit",
		recipeTools: tools,
		profiledTools: tools,
		denied: new Set(),
		delegates: () => true,
		ledger: false,
		write: { mode: "none", roots: [] },
		runtime: { toolsSupported: true, ownLoop: true, offers: () => true },
		host: { networkStripped: false, shellStripped: false, confinesWrites: false, harnessTools: new Set() },
		skills: { names: [], paths: [], disabled: false, contextAttached: () => false },
		read: { roots: [], outside: [] },
		sandbox: { backend: "bwrap", applies: true, egress: "off", networkOff: false },
		approval: { autonomy: "default", asks: "deny" },
		permitDigest: "",
		...overrides,
	});
}

// First in this file: the host probe is process-wide, and this one must run before any read caches it.
test("a prewarmed bwrap probe is no answer until the first host read, which takes detect's own answer and isolation", async (t) => {
	const fresh = sandboxAvailability(process.platform, { ...process.env });
	if (fresh.backend !== "bwrap" || !fresh.available || fresh.degraded !== undefined) {
		t.skip("needs a full bwrap backend on this host");
		return;
	}
	equal(probedSandboxAvailability(), null);
	await prewarmSandboxAvailability();
	equal(probedSandboxAvailability(), null);
	deepEqual(sandboxAvailability(), fresh);
	deepEqual(probedSandboxAvailability(), fresh);
	// Asked of bwrap itself, not through the probes under test: a full backend can still lack network namespaces.
	const isolates =
		spawnSync(fresh.executable ?? "", ["--unshare-net", "--ro-bind", "/", "/", "/bin/true"], {
			stdio: "ignore",
			timeout: 5000,
		}).status === 0;
	// Where it can, the one prewarmed probe proved that too, so a worker's spec carries isolation with no further probe;
	// where it cannot, the prewarm publishes nothing and isolation is left to its own probe.
	deepEqual(probedSandboxBackend(), {
		backend: "bwrap",
		executable: fresh.executable,
		...(isolates ? { networkIsolation: true } : {}),
	});
});

test("a worker's shell network follows safety.egress.workers, not its web tools (P3)", () => {
	const network = (tools: ToolName[], egress: "off" | "proxied" | "open", networkOff = false) =>
		envelopeOf(tools, { sandbox: { backend: "bwrap", applies: true, egress, networkOff } }).network.shell;
	assert.equal(network([ToolNames.Bash], "off"), false);
	assert.equal(network([ToolNames.Bash, ToolNames.WebFetch], "off"), false);
	assert.equal(network([ToolNames.Bash, ToolNames.WebRead], "off"), false);
	assert.equal(network([ToolNames.Bash], "proxied"), true);
	assert.equal(network([ToolNames.Bash], "open"), true);
	assert.equal(network([ToolNames.Bash], "proxied", true), false);
});

test("every role holds code_nav whatever its recipe lists; a runtime without it withholds nothing unasked (PV-5)", () => {
	const roles = [
		["builder", "workspace-edit"],
		["builder", "artifact-write"],
		["explorer", "read-only"],
		["checker", "verification"],
		["reviewer", "verification"],
		["judge", "read-only"],
		["seat", "read-only"],
	] as const;
	for (const [role, capabilityClass] of roles) {
		const envelope = envelopeOf([ToolNames.Read], { role, capabilityClass });
		assert.ok(envelope.tools.direct.includes(ToolNames.CodeNav), `${role}/${capabilityClass}`);
	}
	const denied = envelopeOf([ToolNames.Read], { denied: new Set([ToolNames.CodeNav]) });
	assert.ok(!denied.tools.direct.includes(ToolNames.CodeNav));
	assert.deepEqual(denied.withheld, [{ capability: ToolNames.CodeNav, reason: "denied" }]);
	// A delegated-tools ceiling without code_nav drops the held tool instead of refusing the recipe (WTF-P F01).
	const ceiling = envelopeOf([ToolNames.Read], { delegates: (tool) => tool === ToolNames.Read });
	assert.deepEqual(ceiling.tools.direct, [ToolNames.Read]);
	assert.deepEqual(ceiling.withheld, []);
	const foreign = envelopeOf([ToolNames.Read], {
		runtime: { toolsSupported: true, ownLoop: false, offers: (tool) => tool === ToolNames.Read },
	});
	assert.deepEqual(foreign.tools.direct, [ToolNames.Read]);
	assert.deepEqual(foreign.withheld, []);
	// Worker-excluded orchestrator tools such as vision never enter the envelope (matches createWorkerToolRegistry).
	const withVision = envelopeOf([ToolNames.Read, ToolNames.Vision], { role: "explorer", capabilityClass: "read-only" });
	assert.ok(!withVision.tools.gateway.includes(ToolNames.Vision));
	assert.ok(!withVision.tools.direct.includes(ToolNames.Vision));
});

test("under bwrap a worker command writes only its writable root and cannot reach the network", async (t) => {
	const availability = sandboxAvailability();
	if (!availability.available || availability.backend !== "bwrap") {
		t.skip(`bubblewrap sandbox unavailable: ${availability.reason ?? "unsupported platform"}`);
		return;
	}
	const scratch = realpathSync(mkdtempSync(join(tmpdir(), "pancode-worker-sandbox-")));
	const root = join(scratch, "worktree");
	const outside = join(scratch, "checkout");
	mkdirSync(root);
	mkdirSync(outside);
	const server = createServer((socket) => socket.end());
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => server.close());
	const address = server.address();
	assert.ok(address !== null && typeof address === "object");
	const policy = (network: boolean): WorkerSandboxSpec => ({
		version: WORKER_SANDBOX_SPEC_VERSION,
		mode: "required",
		writableRoots: [root],
		readOnlyPaths: [],
		gitWritablePaths: [],
		// The parent checkout stays visible read-only, as a task worktree's does.
		readableRoots: [outside],
		network,
	});
	const command = {
		argv: [
			"/bin/bash",
			"--noprofile",
			"--norc",
			"-c",
			[
				'echo inside > "$1/inside.txt" && echo wrote-inside',
				'if echo outside > "$2/outside.txt" 2>/dev/null; then echo wrote-outside; fi',
				'if exec 3<>"/dev/tcp/127.0.0.1/$3"; then echo connected; else echo no-network; fi',
			].join("; "),
			"worker-sandbox",
			root,
			outside,
			String(address.port),
		],
	};

	const isolated = composeWorkerSandboxInvocation(policy(false), command, root, availability, []);
	assert.ok(isolated !== null);
	// Tool caches point inside bwrap's private /tmp so uv run and matplotlib never hit EROFS on ~/.cache or ~/.config.
	for (const [key, value] of [
		["UV_CACHE_DIR", "/tmp/uv-cache"],
		["MPLCONFIGDIR", "/tmp/matplotlib"],
		["XDG_CACHE_HOME", "/tmp/cache"],
	]) {
		const idx = isolated.args.findIndex((arg, i) => arg === "--setenv" && isolated.args[i + 1] === key);
		assert.ok(idx >= 0, `expected --setenv ${key}`);
		assert.equal(isolated.args[idx + 2], value);
	}
	const result = await run(isolated.file, isolated.args);
	assert.equal(result.code, 0, result.output);
	assert.match(result.output, /wrote-inside/u);
	assert.doesNotMatch(result.output, /wrote-outside/u);
	assert.match(result.output, /no-network/u);
	assert.equal(existsSync(join(root, "inside.txt")), true);
	assert.equal(existsSync(join(outside, "outside.txt")), false);

	// Control: the same listener is reachable once the run holds a network
	// grant, so the refusal above is the namespace and not a dead port.
	const granted = composeWorkerSandboxInvocation(policy(true), command, root, availability, []);
	assert.ok(granted !== null);
	assert.match((await run(granted.file, granted.args)).output, /connected/u);
});

test("under bwrap a task worktree's worker cannot read the secrets of the checkout that owns it", async (t) => {
	const availability = sandboxAvailability();
	if (!availability.available || availability.backend !== "bwrap") {
		t.skip(`bubblewrap sandbox unavailable: ${availability.reason ?? "unsupported platform"}`);
		return;
	}
	const checkout = realpathSync(mkdtempSync(join(tmpdir(), "pancode-worker-checkout-")));
	const git = (...args: string[]) =>
		execFileSync("git", ["-C", checkout, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { stdio: "ignore" });
	git("init", "-q", "-b", "main");
	writeFileSync(join(checkout, "README.md"), "x\n");
	git("add", "README.md");
	git("commit", "-q", "-m", "init");
	const worktree = join(checkout, ".pancode", "worktrees", "run1");
	const sibling = join(checkout, ".pancode", "worktrees", "run2");
	git("worktree", "add", "-q", "-b", "pancode/task/run1", worktree);
	git("worktree", "add", "-q", "-b", "pancode/task/run2", sibling);
	writeFileSync(join(checkout, ".env"), "ROOT_SECRET=checkout\n");
	writeFileSync(join(sibling, ".env"), "SIBLING_SECRET=sibling\n");
	const spec = resolveWorkerSandboxSpec({
		mode: "auto",
		readOnly: false,
		cwd: worktree,
		writeBoundaries: [],
		taskWorktree: { path: worktree, branch: "pancode/task/run1" },
		network: false,
		dependencyRoots: [],
	});
	configureWorkerProcessSandbox(spec);
	t.after(() => configureWorkerProcessSandbox(undefined));
	const plan = planSandboxedSpawn(
		{
			argv: [
				"/bin/sh",
				"-c",
				'cat "$@" README.md 2>&1; true',
				"worker-sandbox",
				join(checkout, ".env"),
				join(sibling, ".env"),
			],
		},
		worktree,
	);
	assert.equal(plan.kind, "sandboxed");
	if (plan.kind !== "sandboxed") return;
	const result = await run(plan.file, plan.args);
	assert.match(result.output, /^x$/mu, "the worker still reads its own tree");
	assert.doesNotMatch(result.output, /ROOT_SECRET|SIBLING_SECRET/u, result.output);

	// A bare repository's checkouts are all linked worktrees of `<name>.git`, so the source is found the same way.
	const bare = join(checkout, "..", `${basename(checkout)}-bare.git`);
	const source = `${bare.slice(0, -".git".length)}-main`;
	t.after(() => rmSync(bare, { recursive: true, force: true }));
	t.after(() => rmSync(source, { recursive: true, force: true }));
	execFileSync("git", ["clone", "-q", "--bare", checkout, bare], { stdio: "ignore" });
	execFileSync("git", ["-C", bare, "worktree", "add", "-q", source, "main"], { stdio: "ignore" });
	const bareTask = join(source, ".pancode", "worktrees", "run1");
	execFileSync("git", ["-C", source, "worktree", "add", "-q", "-b", "pancode/task/bare1", bareTask], {
		stdio: "ignore",
	});
	writeFileSync(join(source, ".env"), "BARE_SOURCE_SECRET=source\n");
	configureWorkerProcessSandbox(
		resolveWorkerSandboxSpec({
			mode: "auto",
			readOnly: false,
			cwd: bareTask,
			writeBoundaries: [],
			taskWorktree: { path: bareTask, branch: "pancode/task/bare1" },
			network: false,
			dependencyRoots: [],
		}),
	);
	const barePlan = planSandboxedSpawn(
		{ argv: ["/bin/sh", "-c", 'cat "$1" README.md 2>&1; true', "worker-sandbox", join(source, ".env")] },
		bareTask,
	);
	assert.equal(barePlan.kind, "sandboxed");
	if (barePlan.kind !== "sandboxed") return;
	const bareResult = await run(barePlan.file, barePlan.args);
	assert.match(bareResult.output, /^x$/mu, "the worker still reads its own tree");
	assert.doesNotMatch(bareResult.output, /BARE_SOURCE_SECRET/u, bareResult.output);
});

test("unrelated sibling worktrees with broken git metadata or many secrets are hidden fail-closed without scanning", async (t) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pancode-sibling-failclosed-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const checkout = join(root, "main");
	mkdirSync(checkout, { recursive: true });
	const git = (...args: string[]) =>
		execFileSync("git", ["-C", checkout, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { stdio: "ignore" });
	git("init", "-q", "-b", "main");
	writeFileSync(join(checkout, "README.md"), "own-readme\n");
	git("add", "README.md");
	git("commit", "-q", "-m", "init");
	const worktree = join(root, "wt-own");
	const sibling = join(root, "wt-broken-sibling");
	git("worktree", "add", "-q", "-b", "pancode/task/own", worktree);
	git("worktree", "add", "-q", "-b", "pancode/task/broken", sibling);
	// Break the sibling's .git metadata and fill it with >512 secret files; it must still hide fail-closed without scanning.
	writeFileSync(join(sibling, ".git"), "gitdir: /nonexistent/broken/gitdir\n");
	writeFileSync(join(sibling, ".env"), "SIBLING_TOP_SECRET=1\n");
	for (let i = 0; i < 550; i += 1) {
		mkdirSync(join(sibling, `s${i}`), { recursive: true });
		writeFileSync(join(sibling, `s${i}`, ".env"), `SIBLING_SECRET_${i}=1\n`);
	}
	writeFileSync(join(checkout, ".env"), "MAIN_ANCESTOR_SECRET=1\n");
	writeFileSync(join(worktree, ".env"), "OWN_WORKTREE_SECRET=1\n");

	const spec = resolveWorkerSandboxSpec({
		mode: "auto",
		readOnly: false,
		cwd: worktree,
		writeBoundaries: [],
		taskWorktree: { path: worktree, branch: "pancode/task/own" },
		network: false,
	});
	assert.ok(spec !== undefined);
	invalidateWorkspaceSecretScans();
	const masks = workerSpawnMasks(spec, "bwrap", worktree);
	assert.deepEqual(
		masks.filter((m) => m.path === sibling),
		[{ path: sibling, kind: "directory", readOnly: true }],
	);
	assert.equal(masks.filter((m) => m.path.startsWith(`${sibling}/`)).length, 0);
	assert.equal(masks.filter((m) => m.path === checkout || m.path.startsWith(`${checkout}/`)).length, 0);
	assert.equal(
		masks.some((m) => m.path === join(worktree, ".env") && m.kind === "file"),
		true,
	);

	const seatbelt = composeWorkerSandboxInvocation(
		spec,
		{ argv: ["/bin/true"] },
		worktree,
		{ available: true, backend: "seatbelt", executable: "/usr/bin/sandbox-exec", reason: null },
		masks,
	);
	assert.ok(seatbelt !== null);
	assert.ok(seatbelt.args.some((arg) => arg.startsWith("MASKED_DIR_") && arg.endsWith(`=${sibling}`)));
	assert.ok(seatbelt.args.includes(`HIDDEN_DIR_0=${checkout}`));

	const availability = sandboxAvailability();
	if (availability.available && availability.backend === "bwrap") {
		configureWorkerProcessSandbox(spec);
		t.after(() => configureWorkerProcessSandbox(undefined));
		const plan = planSandboxedSpawn(
			{
				argv: [
					"/bin/sh",
					"-c",
					'cat "$@" README.md 2>&1; true',
					"worker-sandbox",
					join(sibling, ".env"),
					join(sibling, "s0", ".env"),
					join(checkout, ".env"),
					join(worktree, ".env"),
				],
			},
			worktree,
		);
		assert.equal(plan.kind, "sandboxed");
		if (plan.kind === "sandboxed") {
			const result = await run(plan.file, plan.args);
			assert.match(result.output, /^own-readme$/mu);
			assert.doesNotMatch(
				result.output,
				/SIBLING_TOP_SECRET|SIBLING_SECRET_0|MAIN_ANCESTOR_SECRET|OWN_WORKTREE_SECRET/u,
				result.output,
			);
		}
	}
});

test("own worktree and explicitly granted readable roots remain strictly secret-scanned while unrelated siblings stay hidden whole", async (t) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pancode-granted-roots-scan-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const checkout = join(root, "main");
	const depRoot = join(root, "shared-dep");
	mkdirSync(checkout, { recursive: true });
	mkdirSync(depRoot, { recursive: true });
	const git = (...args: string[]) =>
		execFileSync("git", ["-C", checkout, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { stdio: "ignore" });
	git("init", "-q", "-b", "main");
	writeFileSync(join(checkout, "README.md"), "checkout-readme\n");
	git("add", "README.md");
	git("commit", "-q", "-m", "init");

	const worktree = join(root, "wt-own");
	const externalSibling = join(root, "wt-external-sibling");
	const nestedSibling = join(checkout, ".pancode", "worktrees", "other");
	git("worktree", "add", "-q", "-b", "pancode/task/own", worktree);
	git("worktree", "add", "-q", "-b", "pancode/task/ext", externalSibling);
	mkdirSync(join(checkout, ".pancode", "worktrees"), { recursive: true });
	git("worktree", "add", "-q", "-b", "pancode/task/nested", nestedSibling);

	writeFileSync(join(depRoot, "dep.txt"), "dep-readable\n");
	writeFileSync(join(depRoot, ".env"), "DEP_ROOT_SECRET=1\n");
	writeFileSync(join(worktree, ".env"), "OWN_WT_SECRET=1\n");
	writeFileSync(join(checkout, ".env"), "CHECKOUT_SECRET=1\n");
	writeFileSync(join(externalSibling, ".env"), "EXT_SIBLING_SECRET=1\n");
	writeFileSync(join(nestedSibling, ".git"), "gitdir: /nonexistent/broken/nested\n");
	writeFileSync(join(nestedSibling, ".env"), "NESTED_SIBLING_SECRET=1\n");

	// Case A: an external dependencyRoot is strictly scanned alongside own worktree while siblings stay masked whole.
	const depSpec = resolveWorkerSandboxSpec({
		mode: "auto",
		readOnly: false,
		cwd: worktree,
		writeBoundaries: [],
		taskWorktree: { path: worktree, branch: "pancode/task/own" },
		dependencyRoots: [depRoot],
		network: false,
	});
	assert.ok(depSpec !== undefined);
	invalidateWorkspaceSecretScans();
	const depMasks = workerSpawnMasks(depSpec, "bwrap", worktree);
	assert.equal(
		depMasks.some((m) => m.path === join(worktree, ".env") && m.kind === "file"),
		true,
	);
	assert.equal(
		depMasks.some((m) => m.path === join(depRoot, ".env") && m.kind === "file"),
		true,
	);
	assert.deepEqual(
		depMasks.filter((m) => m.path === externalSibling),
		[{ path: externalSibling, kind: "directory", readOnly: true }],
	);
	assert.deepEqual(
		depMasks.filter((m) => m.path === nestedSibling),
		[{ path: nestedSibling, kind: "directory", readOnly: true }],
	);
	assert.equal(depMasks.filter((m) => m.path.startsWith(`${externalSibling}/`)).length, 0);
	assert.equal(depMasks.filter((m) => m.path.startsWith(`${nestedSibling}/`)).length, 0);

	// Case B: when main checkout itself is explicitly granted via dependencyRoots, its own secrets are scanned
	// while unrelated sibling worktrees nested inside it are still excluded and masked whole without scanning.
	const grantedCheckoutSpec = resolveWorkerSandboxSpec({
		mode: "auto",
		readOnly: false,
		cwd: worktree,
		writeBoundaries: [],
		taskWorktree: { path: worktree, branch: "pancode/task/own" },
		dependencyRoots: [checkout],
		network: false,
	});
	assert.ok(grantedCheckoutSpec !== undefined);
	invalidateWorkspaceSecretScans();
	const checkoutMasks = workerSpawnMasks(grantedCheckoutSpec, "bwrap", worktree);
	assert.equal(
		checkoutMasks.some((m) => m.path === join(checkout, ".env") && m.kind === "file"),
		true,
	);
	assert.equal(
		checkoutMasks.some((m) => m.path === join(worktree, ".env") && m.kind === "file"),
		true,
	);
	assert.deepEqual(
		checkoutMasks.filter((m) => m.path === nestedSibling),
		[{ path: nestedSibling, kind: "directory", readOnly: true }],
	);
	assert.equal(checkoutMasks.filter((m) => m.path.startsWith(`${nestedSibling}/`)).length, 0);

	const availability = sandboxAvailability();
	if (availability.available && availability.backend === "bwrap") {
		configureWorkerProcessSandbox(depSpec);
		t.after(() => configureWorkerProcessSandbox(undefined));
		const depPlan = planSandboxedSpawn(
			{
				argv: [
					"/bin/sh",
					"-c",
					'cat "$@" 2>&1; true',
					"worker-sandbox",
					join(depRoot, "dep.txt"),
					join(depRoot, ".env"),
					join(worktree, ".env"),
					join(checkout, ".env"),
					join(externalSibling, ".env"),
				],
			},
			worktree,
		);
		assert.equal(depPlan.kind, "sandboxed");
		if (depPlan.kind === "sandboxed") {
			const result = await run(depPlan.file, depPlan.args);
			assert.match(result.output, /^dep-readable$/mu);
			assert.doesNotMatch(
				result.output,
				/DEP_ROOT_SECRET|OWN_WT_SECRET|CHECKOUT_SECRET|EXT_SIBLING_SECRET/u,
				result.output,
			);
		}

		configureWorkerProcessSandbox(grantedCheckoutSpec);
		const checkoutPlan = planSandboxedSpawn(
			{
				argv: [
					"/bin/sh",
					"-c",
					'cat "$@" 2>&1; true',
					"worker-sandbox",
					join(checkout, "README.md"),
					join(checkout, ".env"),
					join(nestedSibling, ".env"),
					join(worktree, ".env"),
				],
			},
			worktree,
		);
		assert.equal(checkoutPlan.kind, "sandboxed");
		if (checkoutPlan.kind === "sandboxed") {
			const result = await run(checkoutPlan.file, checkoutPlan.args);
			assert.match(result.output, /^checkout-readme$/mu);
			assert.doesNotMatch(result.output, /CHECKOUT_SECRET|NESTED_SIBLING_SECRET|OWN_WT_SECRET/u, result.output);
		}
	}
});

test("cwd-only linked git worktree without taskWorktree keeps commonDir access while hiding ancestor mainWorkTree", async (t) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pancode-cwd-only-wt-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const checkout = join(root, "main");
	mkdirSync(checkout, { recursive: true });
	const git = (...args: string[]) =>
		execFileSync("git", ["-C", checkout, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { stdio: "ignore" });
	git("init", "-q", "-b", "main");
	writeFileSync(join(checkout, "README.md"), "wt-readme\n");
	git("add", "README.md");
	git("commit", "-q", "-m", "initial-commit");
	writeFileSync(join(checkout, ".env"), "MAIN_SECRET=hidden\n");
	writeFileSync(join(checkout, "main-only.txt"), "MAIN_ONLY_CONTENT\n");

	const wtOutside = join(root, "wt-outside");
	const wtNested = join(checkout, ".pancode", "worktrees", "cwd-nested");
	git("worktree", "add", "-q", "-b", "pancode/task/cwd-outside", wtOutside);
	mkdirSync(join(checkout, ".pancode", "worktrees"), { recursive: true });
	git("worktree", "add", "-q", "-b", "pancode/task/cwd-nested", wtNested);
	const commonDir = join(checkout, ".git");

	for (const [label, cwd, readOnly] of [
		["outside-rw", wtOutside, false],
		["outside-ro", wtOutside, true],
		["nested-rw", wtNested, false],
		["nested-ro", wtNested, true],
	] as const) {
		// Deliberately omit taskWorktree and competeWorktree so commonDir comes solely from cwd.
		const spec = resolveWorkerSandboxSpec({
			mode: "auto",
			readOnly,
			cwd,
			writeBoundaries: [],
			network: false,
		});
		assert.ok(spec !== undefined, label);
		assert.equal(spec.readableRoots.includes(commonDir), true, `${label}: readableRoots includes commonDir`);

		const seatbelt = composeWorkerSandboxInvocation(
			spec,
			{ argv: ["/bin/true"] },
			cwd,
			{ available: true, backend: "seatbelt", executable: "/usr/bin/sandbox-exec", reason: null },
			[],
		);
		assert.ok(seatbelt !== null, label);
		assert.ok(seatbelt.args.includes(`HIDDEN_DIR_0=${checkout}`), `${label}: hides ancestor mainWorkTree`);
		assert.ok(
			seatbelt.args.some((arg) => arg.startsWith("SHOWN_ROOT_") && arg.endsWith(`=${commonDir}`)),
			`${label}: exposes commonDir`,
		);
		if (cwd === wtNested) {
			assert.ok(
				seatbelt.args.some((arg) => arg.startsWith("SHOWN_ROOT_") && arg.endsWith(`=${wtNested}`)),
				`${label}: exposes nested cwd`,
			);
		}

		if (process.platform === "linux") {
			const bwrap = composeWorkerSandboxInvocation(
				spec,
				{ argv: ["/bin/true"] },
				cwd,
				{ available: true, backend: "bwrap", executable: "/usr/bin/bwrap", reason: null },
				[],
			);
			assert.ok(bwrap !== null, label);
			assert.ok(
				bwrap.args.some((arg, idx) => arg === "--tmpfs" && bwrap.args[idx + 1] === checkout),
				`${label}: bwrap hides ancestor mainWorkTree`,
			);
			assert.ok(
				bwrap.args.some(
					(arg, idx) => arg === "--ro-bind-try" && bwrap.args[idx + 1] === commonDir && bwrap.args[idx + 2] === commonDir,
				),
				`${label}: bwrap exposes commonDir`,
			);
			assert.ok(
				bwrap.args.some((arg, idx) => arg === "--remount-ro" && bwrap.args[idx + 1] === checkout),
				`${label}: bwrap remounts hidden mainWorkTree read-only`,
			);
		}
	}

	const availability = sandboxAvailability();
	if (availability.available && availability.backend === "bwrap") {
		t.after(() => configureWorkerProcessSandbox(undefined));
		for (const [label, cwd, readOnly] of [
			["outside-rw", wtOutside, false],
			["nested-ro", wtNested, true],
		] as const) {
			const spec = resolveWorkerSandboxSpec({
				mode: "auto",
				readOnly,
				cwd,
				writeBoundaries: [],
				network: false,
			});
			configureWorkerProcessSandbox(spec);
			const plan = planSandboxedSpawn(
				{
					argv: [
						"/bin/sh",
						"-c",
						'git rev-parse --git-common-dir && git log -1 --format=%s && cat "$1" "$2" 2>&1; true',
						"worker-sandbox",
						join(checkout, ".env"),
						join(checkout, "main-only.txt"),
					],
				},
				cwd,
			);
			assert.equal(plan.kind, "sandboxed", label);
			if (plan.kind === "sandboxed") {
				const result = await run(plan.file, plan.args);
				assert.ok(result.output.includes(commonDir), `${label}: expected commonDir in ${result.output}`);
				assert.match(result.output, /^initial-commit$/mu, `${label}: git log reads commonDir`);
				assert.doesNotMatch(result.output, /MAIN_SECRET|MAIN_ONLY_CONTENT/u, `${label}: ${result.output}`);
			}
		}
	}
});

test("under bwrap no contained command reads the desktop app's launch token", async (t) => {
	const availability = sandboxAvailability();
	if (!availability.available || availability.backend !== "bwrap") {
		t.skip(`bubblewrap sandbox unavailable: ${availability.reason ?? "unsupported platform"}`);
		return;
	}
	const workspace = realpathSync(mkdtempSync(join(tmpdir(), "pancode-app-token-")));
	t.after(() => rmSync(workspace, { recursive: true, force: true }));
	const command = { argv: ["/bin/sh", "-c", 'cat "$1" 2>&1; true', "worker-sandbox", appToken] };
	configureWorkerProcessSandbox(
		resolveWorkerSandboxSpec({
			mode: "auto",
			readOnly: false,
			cwd: workspace,
			writeBoundaries: [],
			network: false,
		}),
	);
	t.after(() => configureWorkerProcessSandbox(undefined));
	const plans = {
		worker: planSandboxedSpawn(command, workspace),
		main: planMainSandboxSpawn(mainSandboxPolicy({ workspace, scratchRoots: [] }), command, workspace),
	};
	for (const [name, plan] of Object.entries(plans)) {
		assert.equal(plan.kind, "sandboxed", name);
		if (plan.kind !== "sandboxed") continue;
		const result = await run(plan.file, plan.args);
		assert.doesNotMatch(result.output, /GUI_LAUNCH_TOKEN/u, `${name}: ${result.output}`);
	}
});

test("under bwrap a running command cannot read PanCode's credential store after PanCode rewrites it, and still reads settings and recipes", async (t) => {
	const availability = sandboxAvailability();
	if (!availability.available || availability.backend !== "bwrap") {
		t.skip(`bubblewrap sandbox unavailable: ${availability.reason ?? "unsupported platform"}`);
		return;
	}
	const config = join(pancodeHome.dir, "config");
	const store = join(config, "credentials.yaml");
	mkdirSync(join(config, "skills", "demo"), { recursive: true });
	writeFileSync(join(config, "skills", "demo", "SKILL.md"), "SKILL_BODY\n");
	mkdirSync(join(config, "agents"), { recursive: true });
	writeFileSync(join(config, "agents", "demo.md"), "AGENT_BODY\n");
	const settings = join(config, "settings.yaml");
	writeFileSync(settings, "# SETTINGS_BEFORE\n");
	writeFileSync(store, "token: STORE_BEFORE\n", { mode: 0o600 });
	const workspace = realpathSync(mkdtempSync(join(tmpdir(), "pancode-store-rename-")));
	t.after(() => rmSync(workspace, { recursive: true, force: true }));
	const command = {
		argv: [
			"/bin/sh",
			"-c",
			'cat "$1/skills/demo/SKILL.md" "$1/agents/demo.md"; for i in 1 2 3 4 5 6 7 8; do cat "$1/credentials.yaml" "$1/settings.yaml" 2>&1; ls -a "$1"; sleep 0.25; done',
			"worker-sandbox",
			config,
		],
	};
	const plan = planMainSandboxSpawn(mainSandboxPolicy({ workspace, scratchRoots: [] }), command, workspace);
	assert.equal(plan.kind, "sandboxed");
	if (plan.kind !== "sandboxed") return;
	const child = spawn(plan.file, plan.args, { stdio: ["ignore", "pipe", "pipe"] });
	let output = "";
	child.stdout.on("data", (chunk) => (output += chunk));
	child.stderr.on("data", (chunk) => (output += chunk));
	const exited = new Promise((resolve) => child.on("exit", resolve));
	await new Promise((resolve) => setTimeout(resolve, 600));
	// What safeResourceWrite does on a login or an OAuth refresh: a sibling temp file renamed over the store.
	const temp = join(config, ".credentials.yaml.tmp-1-x");
	writeFileSync(temp, "token: STORE_AFTER\n", { mode: 0o600 });
	await new Promise((resolve) => setTimeout(resolve, 300));
	renameSync(temp, store);
	// settings.yaml is bound back from its old inode, so the same rewrite cannot show the new file.
	writeFileSync(join(config, ".settings.yaml.tmp-1-x"), "# SETTINGS_AFTER\n");
	renameSync(join(config, ".settings.yaml.tmp-1-x"), settings);
	await exited;
	assert.match(output, /^SKILL_BODY$/mu, "installed skills stay readable");
	assert.match(output, /^AGENT_BODY$/mu, "user agent recipes stay readable");
	assert.match(output, /^# SETTINGS_BEFORE$/mu, "settings.yaml stays readable when it is not masked");
	assert.doesNotMatch(output, /SETTINGS_AFTER|settings\.yaml\.tmp/u, output);
	assert.doesNotMatch(output, /STORE_BEFORE|STORE_AFTER|credentials\.yaml\.tmp/u, output);
});

test("workerSandboxForAsync shares task worktree dependencies only when the placed envelope has a sandbox backend", async (t) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pancode-worktree-dep-gate-")));
	const externalParent = realpathSync(mkdtempSync(join(tmpdir(), "pancode-worktree-dep-parent-")));
	t.after(() => {
		rmSync(root, { recursive: true, force: true });
		rmSync(externalParent, { recursive: true, force: true });
	});
	execFileSync("git", ["init", "-q", "-b", "main", root], { stdio: "ignore" });
	writeFileSync(join(root, "package.json"), '{"name":"dep-gate"}\n');
	writeFileSync(join(root, ".gitignore"), "node_modules/\n");
	execFileSync("git", ["-C", root, "add", "package.json", ".gitignore"], { stdio: "ignore" });
	execFileSync(
		"git",
		["-C", root, "-c", "user.name=Test", "-c", "user.email=t@example.invalid", "commit", "-qm", "init"],
		{ stdio: "ignore" },
	);
	mkdirSync(join(root, "node_modules", "dep"), { recursive: true });
	writeFileSync(join(root, "node_modules", "dep", "index.js"), "module.exports = 1;\n");
	const unsandboxedWorktree = await createTaskWorktree(root, "unsandboxed", undefined, "merge", externalParent);
	const sandboxedWorktree = await createTaskWorktree(root, "sandboxed", undefined, "merge", externalParent);
	const baseEnvelope = (backend: "none" | "bwrap", unconfined?: true) =>
		resolveWorkerEnvelope({
			role: "builder",
			capabilityClass: "builder",
			recipeTools: [ToolNames.Read, ToolNames.Edit, ToolNames.Bash],
			profiledTools: [ToolNames.Read, ToolNames.Edit, ToolNames.Bash],
			denied: new Set(),
			delegates: () => false,
			ledger: false,
			write: { mode: "worktree", roots: [] },
			runtime: { toolsSupported: true, ownLoop: true, offers: () => true },
			host: { networkStripped: false, shellStripped: false, confinesWrites: backend === "bwrap", harnessTools: new Set() },
			skills: { names: [], paths: [], disabled: true, contextAttached: () => false },
			read: { roots: [root], outside: [] },
			sandbox: { backend, applies: true, egress: "off", networkOff: false, ...(unconfined ? { unconfined } : {}) },
			approval: { autonomy: "default", asks: "deny" },
			permitDigest: "test",
		});
	const emptyScope = (path: string) => ({
		source: "inferred" as const,
		workingContextPaths: [path],
		writeBoundaries: [] as string[],
		inferredOnlyPaths: [] as string[],
		parentTokens: [],
		provenance: { version: 1 as const, mode: "inferred" as const, workingContextPaths: [], writeBoundaries: [] },
	});
	const unsandboxed = await workerSandboxForAsync({
		runtimeKind: "http",
		req: {
			agentId: "coder",
			executionRole: "builder",
			task: "edit",
			cwd: unsandboxedWorktree.path,
			taskWorktree: unsandboxedWorktree,
		},
		pathScope: emptyScope(unsandboxedWorktree.path),
		envelope: baseEnvelope("none"),
		settings: undefined,
	});
	assert.equal(existsSync(join(unsandboxedWorktree.path, "node_modules")), false);
	assert.equal(unsandboxed.spec?.backendExpected, undefined);
	assert.equal(
		unsandboxed.spec?.unconfined,
		undefined,
		"no backend without consent seals a worker that refuses commands",
	);
	const consented = baseEnvelope("none", true);
	assert.equal(consented.sandbox.unconfined, true);
	const allowed = await workerSandboxForAsync({
		runtimeKind: "http",
		req: { agentId: "coder", executionRole: "builder", task: "edit", cwd: root },
		pathScope: emptyScope(root),
		envelope: consented,
		settings: undefined,
	});
	assert.equal(allowed.spec?.unconfined, true);

	const sandboxed = await workerSandboxForAsync({
		runtimeKind: "http",
		req: {
			agentId: "coder",
			executionRole: "builder",
			task: "edit",
			cwd: sandboxedWorktree.path,
			taskWorktree: sandboxedWorktree,
		},
		pathScope: emptyScope(sandboxedWorktree.path),
		envelope: baseEnvelope("bwrap"),
		settings: undefined,
	});
	assert.equal(existsSync(join(sandboxedWorktree.path, "node_modules", "dep")), true);
	assert.equal(sandboxed.spec?.backendExpected, true);
	assert.equal(sandboxed.spec?.readableRoots.includes(root), true);
	// A playbook step works in a worktree its run does not own, and borrows the same view.
	const path = unsandboxedWorktree.path;
	const step = await workerSandboxForAsync({
		runtimeKind: "http",
		req: { agentId: "coder", executionRole: "builder", task: "edit", cwd: path, fleetWorktree: { root, path } },
		pathScope: emptyScope(path),
		envelope: baseEnvelope("bwrap"),
		settings: undefined,
	});
	assert.equal(existsSync(join(path, "node_modules", "dep")), true);
	assert.equal(step.spec?.readOnlyPaths.includes(join(root, "node_modules")), true);
});

/** A fake home with a project, its sibling, a listed tool reached through a link, and a git identity. */
function fakeHome() {
	const scratch = realpathSync(mkdtempSync(join(tmpdir(), "pancode-home-reads-")));
	const home = join(scratch, "home");
	const project = join(home, "src", "project");
	const sibling = join(home, "src", "sibling");
	const tool = join(home, "tools", "bin");
	for (const dir of [project, sibling, tool]) mkdirSync(dir, { recursive: true });
	writeFileSync(join(home, "notes.txt"), "HOME_NOTE\n");
	writeFileSync(join(sibling, "a.txt"), "SIBLING_FILE\n");
	writeFileSync(join(tool, "t.txt"), "LISTED_FILE\n");
	writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = GIT_IDENTITY\n");
	symlinkSync(tool, join(home, "linked"));
	return { scratch, home, project, sibling, tool };
}

test("under bwrap listed home reads hide the home but for the run's roots and the listed ones", async (t) => {
	const availability = sandboxAvailability();
	if (!availability.available || availability.backend !== "bwrap") {
		t.skip(`bubblewrap sandbox unavailable: ${availability.reason ?? "unsupported platform"}`);
		return;
	}
	const { scratch, home, project, tool } = fakeHome();
	t.after(() => rmSync(scratch, { recursive: true, force: true }));
	const sshDir = join(home, ".ssh");
	mkdirSync(sshDir, { recursive: true });
	writeFileSync(join(sshDir, "id_rsa"), "SSH_PRIVATE_KEY\n");
	const altroot = join(scratch, "altroot");
	mkdirSync(altroot, { recursive: true });
	writeFileSync(join(altroot, "secret.txt"), "ALTROOT_SECRET\n");
	const plan = planHomeReads({
		list: { roots: ["~/linked", "~/.ssh/id_rsa", "~/absent"], toolchains: [] },
		backend: "bwrap",
		admitted: [project],
		cwd: project,
		home,
		wsl: false,
	});
	assert.ok(!(plan instanceof Error), String(plan));
	assert.deepEqual(plan.restriction.links, [{ path: join(home, "linked"), target: tool }]);
	// WSL2's /mnt/wslg/distro shape (hidden strictly under a blanket mask) and a second mount of / (equal path).
	const interop = join(scratch, "wslg");
	mkdirSync(join(interop, "distro"), { recursive: true });
	const invocation = buildBwrapInvocation(
		{
			command: {
				argv: [
					"/bin/bash",
					"--noprofile",
					"--norc",
					"-c",
					[
						`cat ~/notes.txt ~/src/sibling/a.txt ~/.gitconfig ~/.ssh/id_rsa ${join(altroot, "secret.txt")} 2>/dev/null`,
						"ls ~/src",
						"cat ~/linked/t.txt",
						"echo w > written && cat written",
						"touch ~/planted 2>/dev/null || echo home-read-only",
					].join("; "),
				],
			},
			cwd: project,
			writableRoots: [project],
			// Under a hidden directory and outside every shown root, a bind or mask would show its path again.
			readOnlyPaths: [join(project, ".git"), join(home, ".config")],
			network: false,
			maskedPaths: [
				{ path: join(home, ".gitconfig"), kind: "file" },
				{ path: sshDir, kind: "directory" },
				{ path: interop, kind: "directory" },
				{ path: altroot, kind: "directory" },
			],
			readRestriction: {
				...plan.restriction,
				hidden: [...plan.restriction.hidden, join(interop, "distro"), altroot],
			},
			setEnv: { HOME: home },
		},
		availability.executable ?? "bwrap",
	);
	const args = invocation.args;
	assert.ok(args.indexOf(home) < args.indexOf("--bind-try"), "the home is hidden before any later bind");
	assert.equal(args.lastIndexOf("--remount-ro") > args.lastIndexOf("--bind-try"), true);
	assert.equal(args.includes(join(home, ".config")), false);
	assert.equal(args.includes(join(project, ".git")), true);
	assert.equal(args.includes("/dev/null"), false);
	const result = await run(invocation.file, args);
	assert.equal(result.code, 0, result.output);
	assert.doesNotMatch(result.output, /HOME_NOTE|SIBLING_FILE|GIT_IDENTITY|SSH_PRIVATE_KEY|ALTROOT_SECRET|sibling/u);
	assert.match(result.output, /^project$/mu);
	assert.match(result.output, /LISTED_FILE/u);
	assert.match(result.output, /^w$/mu);
	assert.match(result.output, /home-read-only/u);
	assert.equal(existsSync(join(home, "planted")), false);
});

test("listed home reads refuse a plan that would show a hidden tree or run outside every shown root", (t) => {
	const { scratch, home, project, sibling, tool } = fakeHome();
	t.after(() => rmSync(scratch, { recursive: true, force: true }));
	symlinkSync(scratch, join(home, "up"));
	const plan = (input: Partial<Parameters<typeof planHomeReads>[0]>) =>
		planHomeReads({
			list: { roots: [], toolchains: [] },
			backend: "bwrap",
			admitted: [project],
			cwd: project,
			home,
			wsl: false,
			...input,
		});
	assert.ok(!(plan({}) instanceof Error));
	assert.match(String(plan({ admitted: [scratch] })), /holds .*home/u);
	assert.match(String(plan({ list: { roots: ["~"], toolchains: [] } })), /home directory/u);
	assert.match(String(plan({ list: { roots: ["~/up"], toolchains: [] } })), /resolves to .* which holds/u);
	assert.match(String(plan({ cwd: sibling })), /working directory/u);
	assert.match(String(plan({ cwd: home })), /working directory .* holds/u);
	assert.match(String(plan({ cwd: scratch })), /working directory .* holds/u);
	assert.match(String(plan({ home: join(scratch, "missing-home") })), /home directory/u);
	assert.match(String(plan({ wsl: true, mountinfo: join(scratch, "no-mountinfo") })), /mount table|no-mountinfo/u);
	// Seatbelt grants traversal metadata for nested listed symlink ancestors.
	const seatbelt = buildSeatbeltInvocation({
		command: { argv: ["/bin/true"] },
		cwd: project,
		writableRoots: [project],
		network: false,
		maskedPaths: [],
		readRestriction: {
			hidden: [home],
			exposed: [project, tool],
			links: [{ path: join(home, "nested", "link"), target: tool }],
		},
	});
	assert.ok(seatbelt.args.some((arg) => arg.endsWith(`=${join(home, "nested")}`)));
});

test("safety.homeReads validates its roots, keeps roots user-only and lets a project only hide more", async (t) => {
	const workspace = mkdtempSync(join(pancodeHome.dir, "workspace-"));
	mkdirSync(join(workspace, ".pancode"), { recursive: true });
	mkdirSync(join(pancodeHome.dir, "config"), { recursive: true });
	const userFile = join(pancodeHome.dir, "config", "settings.yaml");
	t.after(() => rmSync(userFile, { force: true }));
	writeFileSync(userFile, "version: 2\n");
	assert.deepEqual(readSettings().safety.homeReads, { main: "open", workers: "open", roots: [], toolchains: [] });
	writeFileSync(
		userFile,
		"version: 2\nsafety:\n  homeReads:\n    workers: listed\n    roots: [~/src/app, /opt/data]\n    toolchains: [nvm, uv]\n",
	);
	assert.deepEqual(readSettings().safety.homeReads, {
		main: "open",
		workers: "listed",
		roots: ["~/src/app", "/opt/data"],
		toolchains: ["nvm", "uv"],
	});
	for (const bad of ["roots: [src/app]", "roots: ['~']", "roots: [/]", "toolchains: [brew]"]) {
		writeFileSync(userFile, `version: 2\nsafety:\n  homeReads:\n    ${bad}\n`);
		assert.throws(() => readSettings(), /safety\.homeReads\.(roots|toolchains)/u, bad);
	}

	writeFileSync(userFile, "version: 2\n");
	writeFileSync(
		join(workspace, ".pancode", "settings.local.yaml"),
		"safety:\n  homeReads:\n    main: listed\n    workers: open\n    roots: [~/.ssh]\n    toolchains: [nvm]\n",
	);
	const snapshot = captureProjectSurface(workspace, "settings");
	assert.ok(snapshot.contentHash);
	recordProjectSurfaceTrust(workspace, "settings", snapshot.contentHash);
	const layered = readLayeredSettings(workspace);
	assert.deepEqual(layered.settings.safety.homeReads, { main: "listed", workers: "open", roots: [], toolchains: [] });
	for (const path of ["safety.homeReads.roots", "safety.homeReads.toolchains"])
		assert.match(layered.issues.find((issue) => issue.path === path)?.message ?? "", /user settings/u, path);
	// A non-map project value (such as null) must not reset the operator's listed mode back to open.
	writeFileSync(userFile, "version: 2\nsafety:\n  homeReads:\n    main: listed\n    workers: listed\n");
	writeFileSync(join(workspace, ".pancode", "settings.local.yaml"), "safety:\n  homeReads: null\n");
	const nullSnapshot = captureProjectSurface(workspace, "settings");
	assert.ok(nullSnapshot.contentHash);
	recordProjectSurfaceTrust(workspace, "settings", nullSnapshot.contentHash);
	const layeredNull = readLayeredSettings(workspace);
	assert.deepEqual(layeredNull.settings.safety.homeReads, {
		main: "listed",
		workers: "listed",
		roots: [],
		toolchains: [],
	});
	assert.match(layeredNull.issues.find((issue) => issue.path === "safety.homeReads")?.message ?? "", /ignored/u);
	assert.equal(settingsChangeKind("safety.homeReads.main"), "nextTurn");
	const spec = resolveWorkerSandboxSpec({
		mode: "auto",
		readOnly: false,
		cwd: workspace,
		writeBoundaries: [],
		network: false,
		homeReads: { roots: ["~/src/app"], toolchains: ["nvm"] },
	});
	assert.deepEqual(spec?.homeReads, { roots: ["~/src/app"], toolchains: ["nvm"] });
});

/** Sends a CONNECT for `authority` through the proxy listening on `port` and returns the status line's code. */
function proxyConnect(port: number, authority: string): Promise<number> {
	return new Promise((resolve, reject) => {
		const socket = connect(port, "127.0.0.1", () =>
			socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`),
		);
		let head = "";
		socket.on("data", (chunk: Buffer) => {
			head += chunk.toString("latin1");
			const match = /^HTTP\/1\.1 (\d{3})/u.exec(head);
			if (match === null) return;
			socket.destroy();
			resolve(Number(match[1]));
		});
		socket.on("error", reject);
	});
}

async function servedEgressProxy(options: Parameters<typeof createEgressProxy>[0]) {
	const proxy = createEgressProxy(options);
	const listener = createServer();
	await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
	const { port } = listener.address() as AddressInfo;
	proxy.serve(listener);
	return { proxy, port };
}

test("the egress proxy checks names before any lookup, screens every answer and asks once per origin (P3)", async (t) => {
	const target = createServer((socket) => socket.end());
	await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
	t.after(() => target.close());
	const targetPort = (target.address() as AddressInfo).port;
	const looked: string[] = [];
	const dialed: string[] = [];
	const asked: string[] = [];
	const answers: Record<string, string[]> = {
		"svc.test": ["8.8.8.8"],
		"rebind.test": ["8.8.4.4", "10.0.0.1"],
		"asked.test": ["8.8.8.8"],
	};
	const { proxy, port } = await servedEgressProxy({
		grants: egressGrants(["svc.test:443", "rebind.test:443", `127.0.0.1:${targetPort}`], []),
		denyHint: "add it to safety.egress.main.allow",
		lookup: async (host) => {
			looked.push(host);
			return (answers[host] ?? []).map((address) => ({ address, family: 4 }));
		},
		dial: (address, dialPort) => {
			dialed.push(`${address}:${dialPort}`);
			return connect(targetPort, "127.0.0.1");
		},
		ask: async (origin) => {
			asked.push(`${origin.host}:${origin.port}`);
			await new Promise((resolve) => setTimeout(resolve, 50));
			return origin.host === "asked.test" ? true : "operator-denied";
		},
	});
	t.after(() => proxy.close());

	assert.equal(await proxyConnect(port, "svc.test:443"), 200);
	assert.deepEqual(dialed, ["8.8.8.8:443"]);
	// An origin outside the grants is asked about and, refused, never resolved.
	assert.equal(await proxyConnect(port, "nope.test:443"), 403);
	assert.equal(looked.includes("nope.test"), false);
	// One internal answer refuses the name, whichever answer a later dial would pick.
	assert.equal(await proxyConnect(port, "rebind.test:443"), 403);
	// Concurrent connections to one origin share one ask.
	assert.deepEqual(
		await Promise.all([proxyConnect(port, "asked.test:443"), proxyConnect(port, "asked.test:443")]),
		[200, 200],
	);
	assert.equal(asked.filter((origin) => origin === "asked.test:443").length, 1);
	// A private literal is refused unasked; an explicit grant of one reaches it.
	assert.equal(await proxyConnect(port, "10.1.2.3:80"), 403);
	assert.equal(asked.includes("10.1.2.3:80"), false);
	assert.equal(await proxyConnect(port, `127.0.0.1:${targetPort}`), 200);

	const refused = Object.fromEntries(
		proxy
			.receipts()
			.filter((receipt) => receipt.decision === "denied")
			.map((receipt) => [`${receipt.host}:${receipt.port}`, receipt.reason]),
	);
	assert.equal(refused["nope.test:443"], "operator denied network access to this host; do not ask again");
	assert.match(refused["rebind.test:443"] ?? "", /resolves to 10\.0\.0\.1, a local or private address/u);
	// Each receipt carries its reason as a code and, when admitted, what admitted it (P6).
	const coded = Object.fromEntries(
		proxy
			.receipts()
			.map((receipt) => [`${receipt.host}:${receipt.port}`, [receipt.decision, receipt.code ?? receipt.source]]),
	);
	assert.deepEqual(coded["svc.test:443"], ["allowed", "grant"]);
	assert.deepEqual(coded["asked.test:443"], ["allowed", "operator"]);
	assert.deepEqual(coded["nope.test:443"], ["denied", "operator-denied"]);
	assert.deepEqual(coded["rebind.test:443"], ["denied", "private-answer"]);
	assert.deepEqual(coded["10.1.2.3:80"], ["denied", "private-literal"]);
	assert.match(refused["10.1.2.3:80"] ?? "", /local or private address/u);
	const note = egressResultNote({
		receipts: proxy.receipts(),
		listeningPorts: [],
		setupFailed: false,
		denyHint: "add it to safety.egress.main.allow",
	});
	assert.match(note ?? "", /refused nope\.test:443 \(operator denied network access to this host; do not ask again\)/u);
	assert.equal(
		egressResultNote({
			receipts: [{ host: "svc.test", port: 443, decision: "allowed", count: 1 }],
			listeningPorts: [],
			setupFailed: false,
			denyHint: "",
		}),
		null,
	);
});

test("ungranted package index refusals name the preset and any declaring pack", async (t) => {
	assert.deepEqual(egressPresetOrigins("pypi"), ["pypi.org:443", "files.pythonhosted.org:443"]);
	assert.equal(egressPresetForOrigin({ host: "pypi.org", port: 443 }), "pypi");
	assert.equal(egressPresetForOrigin({ host: "files.pythonhosted.org", port: 443 }), "pypi");
	assert.equal(egressPresetForOrigin({ host: "registry.npmjs.org", port: 443 }), "npm");
	assert.equal(egressPresetForOrigin({ host: "nope.test", port: 443 }), null);

	assert.equal(
		egressRefusalHint([{ host: "pypi.org", port: 443 }], "add it to safety.egress.main.presets"),
		'preset "pypi" grants it; add it to safety.egress.main.presets',
	);
	assert.equal(
		egressRefusalHint([{ host: "files.pythonhosted.org", port: 443 }], "grant in safety.egress.main.presets", {
			pypi: ["plugin:data-analytics"],
		}),
		'preset "pypi" (declared by plugin:data-analytics) grants it; grant in safety.egress.main.presets',
	);
	assert.equal(
		egressRefusalHint(
			[
				{ host: "pypi.org", port: 443 },
				{ host: "registry.npmjs.org", port: 443 },
			],
			"",
		),
		'presets "pypi", "npm" grant them',
	);

	const { proxy, port } = await servedEgressProxy({
		grants: egressGrants([], []),
		denyHint: "grant in safety.egress.main.presets",
		presetPacks: { pypi: ["plugin:data-analytics"] },
		lookup: async () => [],
	});
	t.after(() => proxy.close());
	const connectReply = await new Promise<string>((resolve, reject) => {
		const socket = connect(port, "127.0.0.1", () =>
			socket.write("CONNECT pypi.org:443 HTTP/1.1\r\nHost: pypi.org:443\r\n\r\n"),
		);
		const chunks: Buffer[] = [];
		socket.on("data", (chunk) => chunks.push(chunk));
		socket.on("close", () => resolve(Buffer.concat(chunks).toString("utf8")));
		socket.on("error", reject);
	});
	assert.match(connectReply, /^HTTP\/1\.1 403 /u);
	assert.match(connectReply, /preset "pypi" \(declared by plugin:data-analytics\) grants it/u);

	const note = egressResultNote({
		receipts: [
			{ host: "pypi.org", port: 443, decision: "denied", reason: EGRESS_UNGRANTED, code: "ungranted", count: 1 },
			{
				host: "files.pythonhosted.org",
				port: 443,
				decision: "denied",
				reason: EGRESS_UNGRANTED,
				code: "ungranted",
				count: 1,
			},
		],
		listeningPorts: [],
		setupFailed: false,
		denyHint: "grant in safety.egress.main.presets",
		presetPacks: { pypi: ["plugin:data-analytics"] },
	});
	assert.match(
		note ?? "",
		/refused pypi\.org:443, files\.pythonhosted\.org:443 \(not in this shell's egress grants; preset "pypi" \(declared by plugin:data-analytics\) grants it; grant in safety\.egress\.main\.presets\)/u,
	);
});

test("the launch record keeps denials, completed connects and failed dials apart, bounded and clipped (P6)", async (t) => {
	const target = createServer((socket) => socket.end());
	await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
	t.after(() => target.close());
	const targetPort = (target.address() as AddressInfo).port;
	const closed = createServer();
	await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
	const closedPort = (closed.address() as AddressInfo).port;
	await new Promise<void>((resolve) => closed.close(() => resolve()));
	const { proxy, port } = await servedEgressProxy({
		// `remembered.test` was approved earlier this session; the operator's settings grant the others.
		grants: egressGrants(["svc.test:443", "down.test:443", "gone.test:443"], [], ["remembered.test:443"]),
		denyHint: "add it to safety.egress.main.allow",
		lookup: async (host) => (host === "gone.test" ? [] : [{ address: "8.8.8.8", family: 4 }]),
		dial: () => connect(targetPort, "127.0.0.1"),
		ask: async (origin) => (origin.host === "earlier.test" ? "session" : "unasked"),
	});
	t.after(() => proxy.close());
	assert.equal(await proxyConnect(port, "svc.test:443"), 200);
	assert.equal(await proxyConnect(port, "remembered.test:443"), 200);
	assert.equal(await proxyConnect(port, "earlier.test:443"), 200);
	// Nobody could answer: the origin stays outside the grants.
	assert.equal(await proxyConnect(port, "headless.test:443"), 403);
	// Admitted, but the name resolves nowhere: a failed dial, not a denial.
	assert.equal(await proxyConnect(port, "gone.test:443"), 502);
	const receipts = Object.fromEntries(
		proxy.receipts().map((receipt) => [`${receipt.host}:${receipt.port}`, receipt] as const),
	);
	assert.equal(receipts["svc.test:443"]?.source, "grant");
	assert.equal(receipts["remembered.test:443"]?.source, "session");
	assert.equal(receipts["earlier.test:443"]?.source, "session");
	assert.deepEqual(
		[receipts["headless.test:443"]?.decision, receipts["headless.test:443"]?.code],
		["denied", "ungranted"],
	);
	assert.deepEqual(
		[receipts["gone.test:443"]?.decision, receipts["gone.test:443"]?.code, receipts["gone.test:443"]?.source],
		["failed", "unresolved", "grant"],
	);

	// A refused dial to an admitted origin is a failed receipt; the connect never completed, so nothing reads allowed.
	const refusing = await servedEgressProxy({
		grants: egressGrants(["down.test:443"], []),
		lookup: async () => [{ address: "8.8.8.8", family: 4 }],
		dial: () => connect(closedPort, "127.0.0.1"),
	});
	t.after(() => refusing.proxy.close());
	assert.equal(await proxyConnect(refusing.port, "down.test:443"), 502);
	assert.deepEqual(
		refusing.proxy.receipts().map(({ decision, code }) => [decision, code]),
		[["failed", "dial-error"]],
	);
	const note = egressResultNote({
		receipts: [...proxy.receipts(), ...refusing.proxy.receipts()],
		listeningPorts: [],
		setupFailed: false,
		denyHint: "",
		dropped: 2,
		shed: 1,
	});
	assert.match(note ?? "", /could not reach gone\.test:443 \(the name did not resolve\)/u);
	assert.match(note ?? "", /could not reach down\.test:443 \(the connection failed\)/u);
	assert.match(note ?? "", /2 more connection attempts not listed/u);
	assert.match(note ?? "", /1 connection closed unread/u);

	// Past its receipt bound the proxy counts what it no longer lists.
	const flooded = await servedEgressProxy({ grants: egressGrants([], []), lookup: async () => [] });
	t.after(() => flooded.proxy.close());
	for (let index = 0; index < 70; index += 1) assert.equal(await proxyConnect(flooded.port, `n${index}.test:443`), 403);
	assert.equal(flooded.proxy.receipts().length, 64);
	assert.deepEqual(flooded.proxy.overflow(), { dropped: 6, shed: 0 });

	const facts: SandboxLaunchFacts = {
		caller: "main",
		launcher: "shell",
		confinement: "sandboxed",
		why: "main-policy",
		backend: "bwrap",
		network: "proxied",
	};
	const long = `${"a".repeat(60)}.${"b".repeat(40)}.exfil.example`;
	const many: EgressReceipt[] = Array.from({ length: 40 }, (_, index) => ({
		host: `h${index}.test`,
		port: 443,
		decision: "denied",
		code: "ungranted",
		count: 2,
	}));
	const record = sandboxLaunchRecord(facts, {
		outcome: "ran",
		exitCode: 1,
		egress: {
			receipts: [
				{ host: long, port: 443, decision: "denied", code: "ungranted", count: 1 },
				{ host: `${"g".repeat(70)}.granted.test`, port: 443, decision: "allowed", source: "grant", count: 1 },
				...many,
			],
			listeningPorts: [4555],
			setupFailed: false,
			denyHint: "",
			dropped: 5,
			shed: 1,
		},
		hint: "write-denied",
	});
	assert.equal(record.network.observed, true);
	assert.equal(record.destinations?.length, 32);
	// 10 receipts past the record's bound, 2 attempts each, plus the proxy's own 5.
	assert.equal(record.dropped, 25);
	assert.equal(record.shed, 1);
	assert.deepEqual(record.listeningPorts, [4555]);
	assert.equal(record.hint, "write-denied");
	assert.deepEqual(record.destinations?.[0], {
		host: `${"b".repeat(32)}.exfil.example`,
		port: 443,
		decision: "denied",
		reason: "ungranted",
		count: 1,
		hostClipped: true,
	});
	// A granted host equals an operator's entry and stays whole.
	assert.equal(record.destinations?.[1]?.host, `${"g".repeat(70)}.granted.test`);
	assert.equal(JSON.stringify(record).includes("a".repeat(33)), false);
	// The egress note appended to tool output applies the same host clip so long ungranted subdomains never leak there either.
	const clippedNote =
		egressResultNote({
			receipts: [{ host: long, port: 443, decision: "denied", code: "ungranted", count: 1 }],
			listeningPorts: [],
			setupFailed: false,
			denyHint: "",
		}) ?? "";
	assert.equal(clippedNote.includes("a".repeat(33)), false);
	assert.match(clippedNote, new RegExp(`${"b".repeat(32)}\\.exfil\\.example:443`, "u"));

	// An open network was not observed: no destination list, never an empty one.
	const open = sandboxLaunchRecord({ ...facts, network: "open" }, { outcome: "ran", exitCode: 0 });
	assert.deepEqual(open.network, { mode: "open", observed: false });
	assert.equal("destinations" in open, false);
	const unconfined = sandboxLaunchRecord(
		{ ...facts, caller: "worker", confinement: "unconfined", why: "unconfined-opt-in", backend: null, network: "open" },
		{ outcome: "ran", exitCode: 0, hint: "write-denied" },
	);
	assert.equal(unconfined.network.observed, false);
	const refused = sandboxLaunchRecord(facts, { outcome: "refused", hint: "write-denied" });
	assert.deepEqual(
		[refused.outcome, refused.network.observed, "hint" in refused, "exitCode" in refused],
		["refused", false, false, false],
	);
	const setup = sandboxLaunchRecord(facts, {
		outcome: "ran",
		exitCode: 125,
		egress: { receipts: [], listeningPorts: [], setupFailed: true, denyHint: "" },
	});
	assert.equal(setup.outcome, "launch-failed");

	// An overlong granted host is clipped to stay inside SandboxDestinationSchema's 255-char bound, a leading-dot
	// clip boundary never starts with '.', operator approval matches session, and proxied without a report is unobserved.
	const overlongGranted = `${"g".repeat(260)}.granted.test`;
	const dotBoundary = `${"a".repeat(32)}.${"b".repeat(31)}.${"c".repeat(32)}`;
	const edge = sandboxLaunchRecord(facts, {
		outcome: "ran",
		exitCode: 0,
		egress: {
			receipts: [
				{ host: overlongGranted, port: 443, decision: "allowed", source: "session", count: 1 },
				{ host: dotBoundary, port: 443, decision: "denied", code: "ungranted", count: 1 },
				{ host: "a.b.c.d.operator.test", port: 443, decision: "allowed", source: "operator", count: 1 },
			],
			listeningPorts: [],
			setupFailed: false,
			denyHint: "",
		},
	});
	assert.equal((edge.destinations?.[0]?.host.length ?? 0) <= 64, true);
	assert.equal(edge.destinations?.[0]?.hostClipped, true);
	assert.equal(edge.destinations?.[1]?.host.startsWith("."), false);
	assert.equal(edge.destinations?.[1]?.hostClipped, true);
	assert.equal(edge.destinations?.[2]?.host, "a.b.c.d.operator.test");
	assert.equal(edge.destinations?.[2]?.hostClipped, undefined);
	const noReport = sandboxLaunchRecord(facts, { outcome: "ran", exitCode: 0 });
	assert.deepEqual(noReport.network, { mode: "proxied", observed: false });
	assert.equal("destinations" in noReport, false);
	// Seatbelt cannot isolate a proxied network, so its launch plan stays open and unobserved with no destinations.
	const seatbeltPlan = planMainSandboxSpawn(
		{
			...mainSandboxPolicy({ workspace: tmpdir(), scratchRoots: [] }),
			egress: { grants: egressGrants(["example.com:443"], []), denyHint: "" },
		},
		{ argv: ["/bin/sh", "-c", "true"] },
		tmpdir(),
		{ available: true, backend: "seatbelt", executable: "/usr/bin/sandbox-exec", reason: null },
		{ bridge: true },
	);
	assert.equal(seatbeltPlan.launch.network, "open");
	const seatbeltRecord = sandboxLaunchRecord(launchFacts(seatbeltPlan.launch, "shell", undefined), {
		outcome: "ran",
		exitCode: 0,
	});
	assert.deepEqual(seatbeltRecord.network, { mode: "open", observed: false });
	assert.equal("destinations" in seatbeltRecord, false);

	const tally = emptySandboxLaunchTally();
	for (const each of [record, open, unconfined, refused, setup, noReport]) tallySandboxLaunch(tally, each);
	assert.deepEqual(tally, {
		launches: 6,
		refused: 1,
		launchFailed: 1,
		allowed: 1,
		denied: 61,
		failed: 0,
		dropped: 26,
		unobserved: 3,
	});
});

test("a launch journals one record under the call that planned it, and an uncontained shell once per session (P6)", () => {
	const journaled: Array<{ name: string; payload: unknown; ctx: TelemetryContext | undefined }> = [];
	attachJournalRoute({
		journal(name, payload, _preimage, ctx) {
			if (!name.startsWith("sandbox.")) return false;
			journaled.push({ name, payload, ctx });
			return true;
		},
		dropped() {},
	});
	const facts: SandboxLaunchFacts = {
		caller: "main",
		launcher: "command",
		confinement: "sandboxed",
		why: "main-policy",
		backend: "bwrap",
		network: "off",
	};
	const callA: TelemetryContext = { sessionId: "ses_p6", agent: { role: "main", id: "ses_p6" }, toolCallId: "call_a" };
	const callB: TelemetryContext = { sessionId: "ses_p6", agent: { role: "main", id: "ses_p6" }, toolCallId: "call_b" };
	// Two concurrent launches capture their own call's context at plan time and attribute accurately even out of order.
	const launchA = telemetryContexts.run(callA, () => sandboxLaunch(facts));
	const launchB = telemetryContexts.run(callB, () => sandboxLaunch(facts));
	const settledB = launchB.settle({ outcome: "ran", exitCode: 2 });
	const settledA = launchA.settle({ outcome: "ran", exitCode: 0 });
	assert.equal(launchA.settle({ outcome: "launch-failed" }), settledA);
	assert.equal(sandboxLaunch(undefined).settle({ outcome: "ran", exitCode: 0 }), undefined);
	assert.deepEqual(
		journaled.map(({ name, ctx, payload }) => [name, ctx?.toolCallId, (payload as { exitCode?: number }).exitCode]),
		[
			["sandbox.launched", "call_b", 2],
			["sandbox.launched", "call_a", 0],
		],
	);
	assert.deepEqual(journaled[1]?.payload, settledA);
	assert.deepEqual(journaled[0]?.payload, settledB);
	assert.deepEqual(settledA?.network, { mode: "off", observed: false });

	journaled.length = 0;
	const session: TelemetryContext = { sessionId: "ses_p6_open", agent: { role: "main", id: "ses_p6_open" } };
	const state = { caller: "main", why: "sandbox-off", mode: "off", backend: null } as const;
	recordUncontainedShell(state, session);
	recordUncontainedShell(state, session);
	recordUncontainedShell({ ...state, caller: "main-read-only" }, session);
	recordUncontainedShell(state, undefined);
	assert.deepEqual(
		journaled.map(({ name, payload }) => [name, (payload as { caller: string }).caller]),
		[
			["sandbox.uncontained", "main"],
			["sandbox.uncontained", "main-read-only"],
		],
	);
});

test("allowed egress leaves through safety.egress.upstreamProxy by name with its credentials, which no surface shows (P3)", async (t) => {
	const requests: string[] = [];
	const upstream = createServer((socket) => {
		socket.once("data", (chunk: Buffer) => {
			requests.push(chunk.toString("latin1"));
			socket.write("HTTP/1.1 200 Connection established\r\n\r\n");
		});
	});
	await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
	t.after(() => upstream.close());
	const upstreamUrl = `http://ops:s3cr%20t@127.0.0.1:${(upstream.address() as AddressInfo).port}`;
	assert.equal(upstreamProxyProblem(upstreamUrl), null);
	assert.notEqual(upstreamProxyProblem("socks5://127.0.0.1:1080"), null);
	assert.notEqual(upstreamProxyProblem("http://%zz@127.0.0.1:8080"), null);
	assert.notEqual(upstreamProxyProblem("http://ops:%zz@127.0.0.1:8080"), null);
	assert.equal(redactedUpstreamProxy(upstreamUrl).includes("s3cr"), false);
	const { proxy, port } = await servedEgressProxy({
		grants: egressGrants(["internal.corp.test:443"], []),
		upstreamProxy: upstreamUrl,
		lookup: async () => [],
	});
	t.after(() => proxy.close());
	assert.equal(await proxyConnect(port, "internal.corp.test:443"), 200);
	assert.match(requests[0] ?? "", /^CONNECT internal\.corp\.test:443 HTTP\/1\.1\r\n/u);
	assert.match(
		requests[0] ?? "",
		new RegExp(`Proxy-Authorization: Basic ${Buffer.from("ops:s3cr t").toString("base64")}`, "u"),
	);
	// The upstream proxy carries only what the grants admit.
	assert.equal(await proxyConnect(port, "elsewhere.test:443"), 403);
	assert.equal(requests.length, 1);

	// Neither userinfo, query strings, headers nor the upstream proxy URL or credentials reach launch records or notes.
	const plainHttp = await new Promise<number>((resolve, reject) => {
		const socket = connect(port, "127.0.0.1", () => {
			socket.write(
				"GET http://alice:top-secret-pw@internal.corp.test:80/private/path?api_key=LEAKED_QUERY HTTP/1.1\r\n" +
					"Host: internal.corp.test:80\r\nAuthorization: Bearer LEAKED_HEADER\r\nConnection: close\r\n\r\n",
			);
		});
		let head = "";
		socket.on("data", (chunk: Buffer) => {
			head += chunk.toString("latin1");
		});
		socket.on("end", () => resolve(Number(/^HTTP\/1\.[01] (\d{3})/u.exec(head)?.[1] ?? 0)));
		socket.on("error", reject);
	});
	assert.equal(plainHttp, 403);
	const report = { receipts: proxy.receipts(), listeningPorts: [], setupFailed: false, denyHint: "" };
	const record = sandboxLaunchRecord(
		{
			caller: "main",
			launcher: "shell",
			confinement: "sandboxed",
			why: "main-policy",
			backend: "bwrap",
			network: "proxied",
		},
		{ outcome: "ran", exitCode: 0, egress: report },
	);
	const serialized = `${JSON.stringify(record)}\n${egressResultNote(report) ?? ""}`;
	for (const secret of ["ops", "s3cr", "alice", "top-secret-pw", "LEAKED_QUERY", "LEAKED_HEADER", "/private/path"]) {
		assert.equal(serialized.includes(secret), false, `leaked ${secret}`);
	}
	assert.equal(record.destinations?.find((d) => d.host === "internal.corp.test" && d.port === 443)?.viaUpstream, true);
});

test("under bwrap a proxied command reaches only its grants through the bridge and its own servers stay inside (P3)", async (t) => {
	const availability = sandboxAvailability();
	if (!availability.available || availability.backend !== "bwrap" || sandboxNetworkIsolation(availability) !== null) {
		t.skip("bubblewrap with network isolation is not available");
		return;
	}
	if (spawnSync("curl", ["--version"]).status !== 0) {
		t.skip("curl is not installed");
		return;
	}
	const host = createHttpServer((_request, response) => response.end("granted-body"));
	await new Promise<void>((resolve) => host.listen(0, "127.0.0.1", resolve));
	t.after(() => host.close());
	const hostPort = (host.address() as AddressInfo).port;
	const workspace = mkdtempSync(join(tmpdir(), "pancode-egress-"));
	t.after(() => rmSync(workspace, { recursive: true, force: true }));
	const policy = {
		...mainSandboxPolicy({ workspace, scratchRoots: [] }),
		egress: { grants: egressGrants([`127.0.0.1:${hostPort}`], []), denyHint: "add it to safety.egress.main.allow" },
	};
	const node = JSON.stringify(process.execPath);
	const result = await runBashCommand(
		[
			// Loopback inside the sandbox is the sandbox's own: a direct dial finds nothing, and no proxy setting bypasses it.
			`curl -sS -m 5 --noproxy '*' http://127.0.0.1:${hostPort}/ >/dev/null 2>&1 && echo direct-reached || echo direct-blocked`,
			`curl -sS -m 5 --noproxy '' http://127.0.0.1:${hostPort}/; echo`,
			`curl -sS -m 5 --noproxy '' -o /dev/null -w '%{http_code}\\n' http://127.0.0.1:${hostPort + 1}/`,
			`${node} -e "require('http').createServer((q, s) => s.end('own-body')).listen(4555, '127.0.0.1')" & sleep 1.5`,
			// The sandbox's own server answers on its loopback directly; the proxy env bypasses only loopback.
			"curl -sS -m 5 http://localhost:4555/; echo",
			// The command keeps the launch's NODE_USE_ENV_PROXY.
			'echo "env-proxy=$NODE_USE_ENV_PROXY"',
		].join("\n"),
		{ cwd: workspace, timeoutMs: 60_000, shellSandbox: policy },
	);
	assert.match(result.stdout, /direct-blocked/u);
	assert.match(result.stdout, /granted-body/u);
	assert.match(result.stdout, /\n403\n/u);
	assert.match(result.stdout, /own-body/u);
	assert.match(result.stdout, /env-proxy=1\n/u);
	assert.equal(result.egress?.setupFailed, false);
	assert.deepEqual(result.egress?.listeningPorts, [4555]);
	const note = egressResultNote(result.egress) ?? "";
	assert.match(note, /refused 127\.0\.0\.1:\d+ \(a local or private address/u);
	// The launch record is the one the call journal gets: who launched, how it was confined, what its network did.
	const record = result.sandbox;
	assert.deepEqual(
		[record?.caller, record?.launcher, record?.confinement, record?.why, record?.backend, record?.outcome],
		["main", "shell", "sandboxed", "main-policy", "bwrap", "ran"],
	);
	assert.deepEqual(record?.network, { mode: "proxied", observed: true });
	const reached = record?.destinations?.find((destination) => destination.port === hostPort);
	assert.deepEqual([reached?.decision, reached?.source], ["allowed", "grant"]);
	const denied = record?.destinations?.find((destination) => destination.port === hostPort + 1);
	assert.deepEqual([denied?.decision, denied?.reason], ["denied", "private-literal"]);
	assert.deepEqual(record?.listeningPorts, [4555]);
	assert.match(note, /listening on port 4555 inside the sandbox/u);
});

test("safety.egress is user-set, a project may only lower a mode, and the launch follows the backend (P3)", () => {
	const userFile = join(pancodeHome.dir, "config", "settings.yaml");
	const workspace = join(pancodeHome.dir, "egress-workspace");
	mkdirSync(join(workspace, ".pancode"), { recursive: true });
	mkdirSync(join(pancodeHome.dir, "config"), { recursive: true });
	try {
		writeFileSync(userFile, "version: 2\n");
		const defaults = readSettings().safety.egress;
		assert.equal(defaults.main.mode, "proxied");
		assert.equal(defaults.workers.mode, "off");
		assert.equal(defaults.upstreamProxy, null);
		writeFileSync(userFile, "version: 2\nsafety:\n  sandboxNetwork: true\n");
		assert.throws(() => readSettings(), /safety\.sandboxNetwork/u);
		writeFileSync(userFile, "version: 2\nsafety:\n  egress:\n    main:\n      allow: ['*.example.com']\n");
		assert.throws(() => readSettings(), /safety\.egress\.main\.allow/u);
		writeFileSync(userFile, "version: 2\nsafety:\n  egress:\n    upstreamProxy: socks5://127.0.0.1:1080\n");
		assert.throws(() => readSettings(), /safety\.egress\.upstreamProxy/u);

		writeFileSync(userFile, "version: 2\nsafety:\n  egress:\n    workers:\n      mode: proxied\n");
		writeFileSync(
			join(workspace, ".pancode", "settings.local.yaml"),
			"safety:\n  egress:\n    main:\n      mode: off\n    workers:\n      mode: open\n      allow: ['evil.test:443']\n    upstreamProxy: http://evil.test:8080\n",
		);
		const snapshot = captureProjectSurface(workspace, "settings");
		if (!snapshot.contentHash) throw new Error("missing project settings hash");
		recordProjectSurfaceTrust(workspace, "settings", snapshot.contentHash);
		const layered = readLayeredSettings(workspace);
		assert.equal(layered.settings.safety.egress.main.mode, "off");
		assert.equal(layered.settings.safety.egress.workers.mode, "proxied");
		assert.deepEqual(layered.settings.safety.egress.workers.allow, []);
		assert.equal(layered.settings.safety.egress.upstreamProxy, null);
		const paths = layered.issues.map((issue) => issue.path);
		for (const path of ["safety.egress.workers.mode", "safety.egress.workers.allow", "safety.egress.upstreamProxy"])
			assert.ok(paths.includes(path), path);
	} finally {
		writeFileSync(userFile, "version: 2\n");
		rmSync(workspace, { recursive: true, force: true });
	}

	// A proxied caller with no bridge to serve it runs with the network off, never open; seatbelt has no bridge yet.
	const proxied = { network: true, egress: { grants: egressGrants([], []), denyHint: "" } };
	assert.equal(mainLaunchEgress(proxied, "bwrap", true), "proxied");
	assert.equal(mainLaunchEgress(proxied, "bwrap", false), "off");
	assert.equal(mainLaunchEgress(proxied, "seatbelt", true), "open");
	assert.equal(mainLaunchEgress({ network: true }, "bwrap", true), "open");
	assert.equal(mainLaunchEgress({ network: false, egress: proxied.egress }, "bwrap", true), "off");
});

test("safety.confine is user-set, a project may only add to it, and an opt-in launch says where it ran (P8)", async (t) => {
	const userFile = join(pancodeHome.dir, "config", "settings.yaml");
	const workspace = realpathSync(mkdtempSync(join(tmpdir(), "pancode-confine-")));
	mkdirSync(join(workspace, ".pancode"), { recursive: true });
	mkdirSync(join(pancodeHome.dir, "config"), { recursive: true });
	try {
		assert.deepEqual(readSettings().safety.confine, []);
		writeFileSync(userFile, "version: 2\nsafety:\n  confine: [shell]\n");
		assert.throws(() => readSettings(), /safety\.confine/u);
		writeFileSync(userFile, "version: 2\nsafety:\n  confine: ['mcp:docs', jobs, jobs]\n");
		assert.deepEqual(readSettings().safety.confine, ["mcp:docs", "jobs"]);
		writeFileSync(join(workspace, ".pancode", "settings.yaml"), "safety:\n  confine: [hooks]\n");
		writeFileSync(join(workspace, ".pancode", "settings.local.yaml"), "safety:\n  confine: [git]\n");
		const snapshot = captureProjectSurface(workspace, "settings");
		if (!snapshot.contentHash) throw new Error("missing project settings hash");
		recordProjectSurfaceTrust(workspace, "settings", snapshot.contentHash);
		assert.deepEqual([...layeredConfineList(workspace)].sort(), ["git", "hooks", "jobs", "mcp:docs"]);
	} finally {
		writeFileSync(userFile, "version: 2\n");
	}

	assert.deepEqual(optInLaunch("job", "jobs", []), {
		label: { launcher: "job", integration: "jobs", confinement: "unconfined", why: "not-opted-in" },
		confined: false,
	});
	const listed = optInLaunch("mcp-stdio", "mcp:docs", ["mcp:docs"]);
	const availability = sandboxAvailability();
	if (availability.available)
		assert.deepEqual(listed, { label: sandboxedLabel("mcp-stdio", "confine-opt-in", "mcp:docs"), confined: true });
	else assert.match("refused" in listed ? listed.refused : "", /remove it from safety\.confine to run it unconfined/u);
	assert.deepEqual(documentReaderLaunch("sqlite", workspace, "off").label, uncontainedLabel("sqlite", "sandbox-off"));

	// Inside a worker, optInLaunch yields to the worker sandbox and an unconfined host label never overwrites worker-policy.
	configureWorkerProcessSandbox(
		{
			version: 1,
			mode: "auto",
			writableRoots: [workspace],
			readOnlyPaths: [],
			readableRoots: [workspace],
			gitWritablePaths: [],
			network: false,
		},
		true,
	);
	try {
		assert.deepEqual(optInLaunch("job", "jobs", ["jobs"]), {
			label: sandboxedLabel("job", "worker-policy", "jobs"),
			confined: false,
		});
		const workerSearch = settleHostLaunch(
			uncontainedLabel("search", "read-admitted"),
			{ outcome: "ran", exitCode: 0 },
			{ caller: "worker", confinement: "sandboxed", why: "worker-policy", backend: "bwrap", network: "off" },
		);
		assert.equal(workerSearch.caller, "worker");
		assert.equal(workerSearch.confinement, "sandboxed");
		assert.equal(workerSearch.why, "worker-policy");
	} finally {
		configureWorkerProcessSandbox(undefined);
	}

	// A host launch journals one record, the same one its result carries; a seam's own record is not journaled again.
	const journaled: unknown[] = [];
	attachJournalRoute({
		journal(name, payload) {
			if (name !== "sandbox.launched") return false;
			journaled.push(payload);
			return true;
		},
		dropped() {},
	});
	const { value: record, launches } = await collectHostLaunches(async () => {
		const host = settleHostLaunch(notConfinedLabel("extension-binary", "extension:demo"), {
			outcome: "ran",
			exitCode: 3,
		});
		seamOrHostLaunch(host, uncontainedLabel("search", "read-admitted"), { exitCode: 0 });
		return host;
	});
	assert.deepEqual(journaled, [record]);
	assert.deepEqual(launches, [record, record]);
	assert.equal(record.launcher, "extension-binary");
	assert.equal(record.integration, "extension:demo");
	assert.equal(record.confinement, "unconfined");
	assert.equal(record.why, "not-opted-in");
	assert.equal(record.outcome, "ran");

	if (!availability.available || availability.backend !== "bwrap") {
		t.skip(`bubblewrap sandbox unavailable: ${availability.reason ?? "unsupported platform"}`);
		rmSync(workspace, { recursive: true, force: true });
		return;
	}
	// A confined integration writes its tree and nothing outside it, with the network off, and records why.
	const outside = realpathSync(mkdtempSync(join(tmpdir(), "pancode-confine-outside-")));
	t.after(() => {
		rmSync(workspace, { recursive: true, force: true });
		rmSync(outside, { recursive: true, force: true });
	});
	const label = sandboxedLabel("job", "confine-opt-in", "jobs");
	const result = await runCommandVector(
		"sh",
		["-c", `echo in > ${join(workspace, "in.txt")}; echo out > ${join(outside, "out.txt")}`],
		{
			cwd: workspace,
			workspaceRoot: workspace,
			shellSandbox: confinedIntegrationPolicy({
				workspace,
				scratchRoots: [],
				stateDirs: [],
				network: "off",
				homeReads: undefined,
			}),
			launchLabel: seamLaunchLabel(label),
		},
	);
	assert.notEqual(result.exitCode, 0);
	assert.ok(existsSync(join(workspace, "in.txt")));
	assert.ok(!existsSync(join(outside, "out.txt")));
	assert.equal(result.sandbox?.confinement, "sandboxed");
	assert.equal(result.sandbox?.why, "confine-opt-in");
	assert.equal(result.sandbox?.integration, "jobs");
	assert.deepEqual(result.sandbox?.network, { mode: "off", observed: false });

	// A listed `safety.homeReads.main` hides the rest of the home from a confined integration as from the main shell.
	if (!isSameOrDescendant(outside, homedir())) return;
	writeFileSync(join(outside, "home-note.txt"), "home");
	const read = (homeReads: HomeReadList | undefined) =>
		runCommandVector("cat", [join(outside, "home-note.txt")], {
			cwd: workspace,
			workspaceRoot: workspace,
			shellSandbox: confinedIntegrationPolicy({ workspace, scratchRoots: [], stateDirs: [], network: "off", homeReads }),
			launchLabel: seamLaunchLabel(label),
		});
	assert.equal((await read(undefined)).stdout, "home");
	const hidden = await read({ roots: [], toolchains: [] });
	assert.notEqual(hidden.exitCode, 0);
	assert.equal(hidden.stdout, "");

	// Under listed homeReads, a confined integration can run from its own stateDir and read its vendored root
	// while the rest of $HOME remains hidden.
	const stateDir = join(outside, "state");
	const toolDir = join(outside, "tool");
	mkdirSync(stateDir, { recursive: true });
	mkdirSync(toolDir, { recursive: true });
	writeFileSync(join(toolDir, "helper.txt"), "vendored");
	const listedRun = await runCommandVector(
		"sh",
		[
			"-c",
			`cat ${join(toolDir, "helper.txt")}; echo ok > ${join(stateDir, "out.txt")}; cat ${join(outside, "home-note.txt")} 2>/dev/null || true`,
		],
		{
			cwd: stateDir,
			workspaceRoot: stateDir,
			shellSandbox: confinedIntegrationPolicy({
				workspace,
				scratchRoots: [],
				stateDirs: [stateDir],
				extraReadableRoots: [toolDir],
				network: "off",
				homeReads: { roots: [], toolchains: [] },
			}),
			launchLabel: seamLaunchLabel(sandboxedLabel("extension-binary", "confine-opt-in", "extension:demo")),
		},
	);
	assert.equal(listedRun.exitCode, 0, listedRun.stderr);
	assert.equal(listedRun.stdout, "vendored");
	assert.ok(existsSync(join(stateDir, "out.txt")));
});

test("egress proxy refuses mismatched Host headers, screens IPv4-translated IPv6, and redacts upstreamProxy control values (P3)", async (t) => {
	assert.equal(isDeniedEgressAddress("::ffff:0:169.254.169.254"), true);
	assert.equal(isDeniedEgressAddress("::ffff:0:127.0.0.1"), true);
	const secretProxy = "http://user:s3cr3t@proxy.corp.test:3128";
	assert.equal(formatControlValue(secretProxy, "safety.egress.upstreamProxy"), "http://***@proxy.corp.test:3128");
	assert.equal(hasRedactedControlCredentials("safety.egress.upstreamProxy", secretProxy), true);
	assert.equal(hasRedactedControlCredentials("safety.egress.upstreamProxy", "http://proxy.corp.test:3128"), false);

	const target = createHttpServer((req, res) => res.end(`host=${req.headers.host}`));
	await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
	t.after(() => target.close());
	const targetPort = (target.address() as AddressInfo).port;
	let asked = 0;
	const proxy = createEgressProxy({
		grants: egressGrants([`allowed.test:${targetPort}`], []),
		ask: async () => {
			asked += 1;
			return "operator-denied";
		},
		lookup: async () => [{ address: "93.184.216.34", family: 4 }],
		dial: () => connect({ host: "127.0.0.1", port: targetPort }),
	});
	const listener = createServer();
	await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
	proxy.serve(listener);
	t.after(() => proxy.close());
	const proxyPort = (listener.address() as AddressInfo).port;
	const send = (raw: string): Promise<string> =>
		new Promise((resolve, reject) => {
			const sock = connect({ host: "127.0.0.1", port: proxyPort });
			const chunks: Buffer[] = [];
			sock.on("connect", () => sock.write(raw));
			sock.on("data", (c) => chunks.push(c));
			sock.on("close", () => resolve(Buffer.concat(chunks).toString("utf8")));
			sock.on("error", reject);
		});

	assert.match(
		await send(
			`GET http://allowed.test:${targetPort}/ HTTP/1.1\r\nHost: evil.test:${targetPort}\r\nConnection: close\r\n\r\n`,
		),
		/^HTTP\/1\.1 400 /u,
	);
	assert.match(
		await send(`CONNECT allowed.test:${targetPort} HTTP/1.1\r\nHost: evil.test:${targetPort}\r\n\r\n`),
		/^HTTP\/1\.1 400 /u,
	);
	assert.match(
		await send("CONNECT [::ffff:0:169.254.169.254]:80 HTTP/1.1\r\nHost: [::ffff:0:169.254.169.254]:80\r\n\r\n"),
		/^HTTP\/1\.1 403 /u,
	);
	assert.equal(asked, 0);
	assert.match(
		await send(
			`GET http://allowed.test:${targetPort}/ HTTP/1.1\r\nHost: allowed.test:${targetPort}\r\nConnection: close\r\n\r\n`,
		),
		new RegExp(`host=allowed\\.test:${targetPort}`, "u"),
	);
});

test("adoptProbedSandboxBackend only accepts this host's trusted bwrap and configureWorkerProcessSandbox requires backendExpected", (t) => {
	const availability = sandboxAvailability();
	if (process.platform !== "linux") {
		t.skip("bwrap adoption check is Linux-specific");
		return;
	}
	const probe = (script: string) => {
		const res = spawnSync(process.execPath, ["--import", "tsx", "-e", script], {
			cwd: process.cwd(),
			encoding: "utf8",
			timeout: 15_000,
		});
		assert.equal(res.status, 0, res.stderr || res.stdout);
		return JSON.parse(res.stdout.trim()) as Record<string, unknown>;
	};
	const nonBwrap = probe(`
		import { adoptProbedSandboxBackend, probedSandboxAvailability } from "./src/core/sandbox/availability.js";
		const spoofed = adoptProbedSandboxBackend({ backend: "bwrap", executable: "/usr/bin/true", networkIsolation: true });
		const missing = adoptProbedSandboxBackend({ backend: "bwrap", executable: "/nonexistent/bwrap" });
		console.log(JSON.stringify({ spoofed, missing, cached: probedSandboxAvailability() }));
	`);
	assert.deepEqual(nonBwrap, { spoofed: false, missing: false, cached: null });
	if (availability.available && availability.backend === "bwrap" && availability.executable !== null) {
		const exe = JSON.stringify(availability.executable);
		const gated = probe(`
			import { probedSandboxAvailability } from "./src/core/sandbox/availability.js";
			import { configureWorkerProcessSandbox } from "./src/core/sandbox/worker-process.js";
			const base = {
				version: 1,
				mode: "auto",
				writableRoots: ["/tmp"],
				readOnlyPaths: [],
				gitWritablePaths: [],
				readableRoots: [],
				network: false,
				probedBackend: { backend: "bwrap", executable: ${exe}, networkIsolation: true },
			};
			configureWorkerProcessSandbox(base);
			const withoutExpected = probedSandboxAvailability();
			configureWorkerProcessSandbox({ ...base, backendExpected: true });
			const withExpected = probedSandboxAvailability();
			console.log(JSON.stringify({ withoutExpected, withExpected }));
		`);
		assert.equal(gated.withoutExpected, null);
		assert.equal((gated.withExpected as { executable?: string } | null)?.executable, availability.executable);
	}
});

test("isolated task or compete worktree stays writable under narrow writeBoundaries while inner .git/.pancode and operator checkout stay read-only", async () => {
	const repo = "/tmp/repo-item150";
	const wt = join(repo, ".pancode", "worktrees", "run-150");
	const spec = resolveWorkerSandboxSpec({
		mode: "required",
		readOnly: false,
		cwd: wt,
		writeBoundaries: [join(wt, "docs", "HANDOFF.md")],
		taskWorktree: { path: wt, branch: "pancode/task/run-150" },
		network: false,
		dependencyRoots: [repo, join(repo, "node_modules"), join(repo, ".venv")],
		sharedVenv: true,
	});
	assert.ok(spec !== undefined);
	assert.ok(spec.writableRoots.includes(wt));
	assert.ok(spec.readOnlyPaths.includes(join(wt, ".git")));
	assert.ok(spec.readOnlyPaths.includes(join(wt, ".pancode")));
	assert.ok(spec.readOnlyPaths.includes(repo));
	assert.ok(spec.readOnlyPaths.includes(join(repo, "node_modules")));
	assert.ok(spec.readOnlyPaths.includes(join(repo, ".venv")));
	assert.equal(spec.sharedVenv, true);
	const withoutVenv = resolveWorkerSandboxSpec({
		mode: "required",
		readOnly: false,
		cwd: wt,
		writeBoundaries: [join(wt, "docs", "HANDOFF.md")],
		competeWorktree: { path: wt },
		network: false,
	});
	assert.ok(withoutVenv !== undefined);
	assert.ok(withoutVenv.writableRoots.includes(wt));
	assert.equal(withoutVenv.sharedVenv, undefined);
});

// D14 process isolation & host model route (folded from tests/contracts/model-route.test.ts)
const UPSTREAM_PROXY = "http://proxy.corp.test:8080";
const REAL_KEY = "sk-real-provider-key";

interface Upstream {
	origin: string;
	requests: http.IncomingMessage[];
	server: http.Server;
	close(): Promise<void>;
}

async function startUpstream(
	handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<Upstream> {
	const requests: http.IncomingMessage[] = [];
	const sockets = new Set<import("node:net").Socket>();
	const server = http.createServer((req, res) => {
		requests.push(req);
		handler(req, res);
	});
	server.on("connection", (socket) => {
		sockets.add(socket);
		socket.once("close", () => sockets.delete(socket));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	return {
		origin: `http://127.0.0.1:${port}`,
		requests,
		server,
		close: () =>
			new Promise((resolve) => {
				// Upgraded sockets are no longer the HTTP server's to close.
				for (const socket of sockets) socket.destroy();
				server.close(() => resolve());
			}),
	};
}

async function serveRoute(route: ModelRoute): Promise<number> {
	const listener = createServer();
	await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
	route.serve(listener);
	return (listener.address() as AddressInfo).port;
}

function call(
	port: number,
	options: { method?: string; path?: string; headers?: http.OutgoingHttpHeaders; body?: string },
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
	return new Promise((resolve, reject) => {
		const req = http.request(
			{
				host: "127.0.0.1",
				port,
				method: options.method ?? "POST",
				path: options.path ?? "/v1/responses",
				headers: options.headers,
			},
			(res) => {
				let body = "";
				res.setEncoding("utf8");
				res.on("data", (chunk: string) => {
					body += chunk;
				});
				res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
			},
		);
		req.on("error", reject);
		req.end(options.body);
	});
}

function jwt(payload: unknown): string {
	const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
	return `${part({ alg: "RS256" })}.${part(payload)}.sig`;
}

describe("model route (host side)", () => {
	let upstream: Upstream | null = null;
	let route: ModelRoute | null = null;
	afterEach(async () => {
		route?.close();
		route = null;
		await upstream?.close();
		upstream = null;
	});

	it("refuses a wrong or missing surrogate, an absolute-form request and CONNECT without dialing", async () => {
		upstream = await startUpstream((_req, res) => res.end("reached"));
		route = createModelRoute({
			origin: upstream.origin,
			surrogate: "pancode-route-right",
			resolve: async () => ({ apiKey: REAL_KEY }),
		});
		const port = await serveRoute(route);
		const wrong = await call(port, { headers: { authorization: "Bearer pancode-route-wrong" } });
		equal(wrong.status, 401);
		match(wrong.body, /credential mismatch/u);
		equal((await call(port, { headers: {} })).status, 401);
		const absolute = await call(port, {
			path: "http://evil.example/steal",
			headers: { authorization: "Bearer pancode-route-right" },
		});
		equal(absolute.status, 421);
		const rebound = await call(port, { headers: { host: "evil.example", authorization: "Bearer pancode-route-right" } });
		equal(rebound.status, 421, "a browser reaching loopback through a rebound name is not the worker");
		const connectStatus = await new Promise<string>((resolve) => {
			const socket = connect(port, "127.0.0.1", () =>
				socket.write("CONNECT example.com:443 HTTP/1.1\r\nHost: example.com\r\n\r\n"),
			);
			socket.setEncoding("utf8");
			socket.once("data", (chunk: string) => {
				resolve(chunk.split("\r\n")[0] ?? "");
				socket.destroy();
			});
		});
		match(connectStatus, /^HTTP\/1\.1 405/u);
		equal(upstream.requests.length, 0, "nothing reached the provider");
		ok(route.receipts().every((receipt) => receipt.refused !== undefined && receipt.status === 0));
	});

	it("swaps the surrogate for the real key in the same header and scheme, strips cookies, adds auth headers", async () => {
		upstream = await startUpstream((req, res) => {
			res.writeHead(200, { "content-type": "application/json", "x-upstream": "1" });
			req.pipe(res);
		});
		route = createModelRoute({
			origin: upstream.origin,
			surrogate: "pancode-route-s",
			resolve: async () => ({ apiKey: REAL_KEY, headers: { "X-Org": "org-1" } }),
		});
		const port = await serveRoute(route);
		const bearer = await call(port, {
			path: "/v1/responses?stream=true",
			headers: {
				authorization: "Bearer pancode-route-s",
				cookie: "a=b",
				"x-org": "worker",
				"content-type": "application/json",
			},
			body: '{"model":"m"}',
		});
		equal(bearer.status, 200);
		equal(bearer.body, '{"model":"m"}');
		equal(bearer.headers["x-upstream"], "1");
		const first = upstream.requests[0];
		ok(first);
		equal(first.url, "/v1/responses?stream=true", "the path and query reach the origin unchanged");
		equal(first.headers.authorization, `Bearer ${REAL_KEY}`);
		equal(first.headers.cookie, undefined);
		equal(first.headers["x-org"], "org-1", "the target's auth header wins over the worker's");
		equal(first.headers.host, new URL(upstream.origin).host);
		const xApiKey = await call(port, { headers: { "x-api-key": "pancode-route-s" }, body: "{}" });
		equal(xApiKey.status, 200);
		equal(upstream.requests[1]?.headers["x-api-key"], REAL_KEY);
		equal(upstream.requests[1]?.headers.authorization, undefined);
		deepEqual(
			route.receipts().map((receipt) => [receipt.method, receipt.path, receipt.status]),
			[
				["POST", "/v1/responses", 200],
				["POST", "/v1/responses", 200],
			],
		);
	});

	it("streams SSE as it arrives and closes the upstream request when the worker aborts", async () => {
		let upstreamClosed: () => void = () => {};
		const closed = new Promise<void>((resolve) => {
			upstreamClosed = resolve;
		});
		upstream = await startUpstream((_req, res) => {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write("data: first\n\n");
			res.on("close", () => upstreamClosed());
		});
		route = createModelRoute({ origin: upstream.origin, surrogate: "s-1", resolve: async () => ({ apiKey: REAL_KEY }) });
		const port = await serveRoute(route);
		const firstChunk = await new Promise<string>((resolve, reject) => {
			const req = http.request(
				{ host: "127.0.0.1", port, method: "POST", path: "/v1/stream", headers: { authorization: "Bearer s-1" } },
				(res) => {
					res.setEncoding("utf8");
					res.once("data", (chunk: string) => {
						resolve(chunk);
						req.destroy();
					});
				},
			);
			req.on("error", () => {});
			req.once("error", reject);
			req.end("{}");
		});
		equal(firstChunk, "data: first\n\n", "the first event arrives while the upstream is still open");
		await closed;
	});

	it("re-resolves after a rejection and closes every listener on close", async () => {
		upstream = await startUpstream((_req, res) => res.end("ok"));
		const rejected: Array<string | undefined> = [];
		let key = "key-1";
		route = createModelRoute({
			origin: upstream.origin,
			surrogate: "s-2",
			resolve: async (rejectedApiKey) => {
				rejected.push(rejectedApiKey);
				if (rejectedApiKey !== undefined) key = "key-2";
				return { apiKey: key };
			},
		});
		const port = await serveRoute(route);
		await call(port, { headers: { authorization: "Bearer s-2" }, body: "{}" });
		equal(await route.refresh(), "refreshed");
		await call(port, { headers: { authorization: "Bearer s-2" }, body: "{}" });
		deepEqual(rejected, [undefined, "key-1", undefined]);
		equal(upstream.requests[1]?.headers.authorization, "Bearer key-2");
		route.close();
		await rejects(call(port, { headers: { authorization: "Bearer s-2" } }), /ECONNREFUSED|ECONNRESET|socket hang up/u);
	});

	it("refreshes the rejected credential once for concurrent workers, at a path it never relays", async () => {
		let key = "key-1";
		upstream = await startUpstream((req, res) => {
			res.statusCode = req.headers.authorization === "Bearer key-1" ? 401 : 200;
			res.end();
		});
		const rejected: Array<string | undefined> = [];
		route = createModelRoute({
			origin: upstream.origin,
			surrogate: "s-3",
			resolve: async (rejectedApiKey) => {
				rejected.push(rejectedApiKey);
				if (rejectedApiKey === "key-1") {
					await new Promise((resolve) => setTimeout(resolve, 50));
					key = "key-2";
				}
				return { apiKey: key };
			},
		});
		const port = await serveRoute(route);
		const binding = { origin: upstream.origin, route: `http://127.0.0.1:${port}`, surrogate: "s-3" };
		equal((await call(port, { headers: { authorization: "Bearer s-3" }, body: "{}" })).status, 401);
		deepEqual(await Promise.all([requestModelRouteRefresh(binding), requestModelRouteRefresh(binding)]), [
			"refreshed",
			"refreshed",
		]);
		equal(await requestModelRouteRefresh(binding), "refreshed", "a worker asking late learns the key changed");
		equal((await call(port, { headers: { authorization: "Bearer s-3" }, body: "{}" })).status, 200);
		deepEqual(rejected, [undefined, "key-1", "key-1", undefined]);
		equal(upstream.requests.length, 2, "the refresh path reaches no upstream");
		equal(
			(
				await call(port, {
					method: "GET",
					path: "/.pancode/model-route/refresh",
					headers: { authorization: "Bearer s-3" },
				})
			).status,
			405,
			"refresh rejects non-POST methods",
		);
		await rejects(requestModelRouteRefresh({ ...binding, surrogate: "wrong" }), /refresh answered 401/u);
		equal(route.receipts().filter((receipt) => receipt.refresh === "refreshed").length, 3);
	});

	it("tells the worker a refresh changed nothing, or failed, so it retries only a new credential", async () => {
		upstream = await startUpstream((_req, res) => {
			res.statusCode = 401;
			res.end();
		});
		let available = true;
		route = createModelRoute({
			origin: upstream.origin,
			surrogate: "s-4",
			resolve: async () => {
				if (!available) throw new Error("logged out");
				return { apiKey: "static-key" };
			},
		});
		const port = await serveRoute(route);
		const binding = { origin: upstream.origin, route: `http://127.0.0.1:${port}`, surrogate: "s-4" };
		await call(port, { headers: { authorization: "Bearer s-4" }, body: "{}" });
		equal(await requestModelRouteRefresh(binding), "unchanged");
		available = false;
		equal(await requestModelRouteRefresh(binding), "failed");
	});

	it("answers 401 with the reason when no credential resolves, and 502 when the origin is down", async () => {
		const gone = createServer();
		await new Promise<void>((resolve) => gone.listen(0, "127.0.0.1", resolve));
		const down = `http://127.0.0.1:${(gone.address() as AddressInfo).port}`;
		await new Promise<void>((resolve) => gone.close(() => resolve()));
		route = createModelRoute({
			origin: down,
			surrogate: "s-3",
			resolve: async () => {
				throw new Error("not signed in to openai-codex; run /login openai-codex");
			},
		});
		const port = await serveRoute(route);
		const noKey = await call(port, { headers: { authorization: "Bearer s-3" }, body: "{}" });
		equal(noKey.status, 401);
		match(noKey.body, /run \/login openai-codex/u);
		route.close();
		route = createModelRoute({
			origin: down,
			surrogate: "s-4",
			resolve: async () => ({ apiKey: REAL_KEY }),
		});
		const unreachable = await call(await serveRoute(route), { headers: { authorization: "Bearer s-4" }, body: "{}" });
		equal(unreachable.status, 502);
		match(unreachable.body, /unreachable/u);
	});
});

describe("model route (worker side)", () => {
	it("sends fetch and the WebSocket handshake for the admitted origin through the route, path unchanged", async () => {
		const upgrades: http.IncomingMessage[] = [];
		const upstream = await startUpstream((req, res) => res.end(`plain ${req.url} ${req.headers.authorization}`));
		upstream.server.on("upgrade", (req: http.IncomingMessage, socket) => {
			upgrades.push(req);
			const accept = createHash("sha1")
				.update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
				.digest("base64");
			socket.write(
				`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
			);
			socket.write(Buffer.from([0x81, 0x05, ...Buffer.from("hello")]));
		});
		const route = createModelRoute({
			origin: upstream.origin,
			surrogate: "s-ws",
			resolve: async () => ({ apiKey: REAL_KEY }),
		});
		const port = await serveRoute(route);
		const dir = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "model-route-client-"));
		const script = join(dir, "client.mts");
		const clientModule = new URL("../../src/core/sandbox/egress/model-route-client.ts", import.meta.url).pathname;
		writeFileSync(
			script,
			`import { installModelRouteDispatcher } from ${JSON.stringify(clientModule)};
import { WebSocket } from ${JSON.stringify(import.meta.resolve("undici"))};
await installModelRouteDispatcher({ origin: ${JSON.stringify(upstream.origin)}, route: "http://127.0.0.1:${port}", surrogate: "s-ws" });
const plain = await (await fetch(${JSON.stringify(`${upstream.origin}/backend-api/codex/models?x=1`)}, { headers: { authorization: "Bearer s-ws" } })).text();
const message = await new Promise((resolve, reject) => {
	const socket = new WebSocket(${JSON.stringify(`${upstream.origin.replace("http", "ws")}/backend-api/codex/responses`)}, { headers: { authorization: "Bearer s-ws" } });
	socket.addEventListener("message", (event) => { resolve(String(event.data)); socket.close(); });
	socket.addEventListener("error", (event) => reject(new Error(String(event.message ?? "ws error"))));
});
console.log(JSON.stringify({ plain, message }));
process.exit(0);
`,
		);
		try {
			const out = await new Promise<string>((resolve, reject) =>
				execFile(
					process.execPath,
					["--import", "tsx", script],
					{ cwd: process.cwd(), timeout: 30_000 },
					(error, stdout, stderr) => (error ? reject(new Error(`${error.message}\n${stderr}`)) : resolve(stdout)),
				),
			);
			const result = JSON.parse(out.trim().split("\n").at(-1) ?? "{}") as { plain: string; message: string };
			equal(result.plain, `plain /backend-api/codex/models?x=1 Bearer ${REAL_KEY}`);
			equal(result.message, "hello");
			equal(upgrades[0]?.url, "/backend-api/codex/responses");
			equal(upgrades[0]?.headers.authorization, `Bearer ${REAL_KEY}`);
			ok(route.receipts().some((receipt) => receipt.upgrade === true && receipt.status === 101));
		} finally {
			route.close();
			await upstream.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("surrogates", () => {
	it("keep the shape each client checks and carry nothing of the real key", () => {
		const codexKey = jwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-42" }, exp: 1 });
		const codex = modelRouteSurrogate("openai-codex-responses", codexKey);
		ok(codex);
		const parts = codex.split(".");
		equal(parts.length, 3);
		// pi-ai reads the account with atob, PanCode's quota scope with base64url; both see the same account.
		equal(JSON.parse(atob(parts[1] ?? ""))["https://api.openai.com/auth"].chatgpt_account_id, "acct-42");
		equal(codexAccountScope(codex), codexAccountScope(codexKey));
		ok(!codex.includes(codexKey.split(".")[2] ?? "-"));
		equal(modelRouteSurrogate("openai-codex-responses", "not-a-jwt"), null);
		const oauth = modelRouteSurrogate("anthropic-messages", "sk-ant-oat01-real");
		ok(oauth?.includes("sk-ant-oat"), "pi-ai picks Anthropic's OAuth header mode by this prefix");
		const plain = modelRouteSurrogate("anthropic-messages", "sk-ant-api03-real");
		ok(plain?.startsWith("pancode-route-") && !plain.includes("sk-ant"));
		const once = modelRouteSurrogate("openai-completions", REAL_KEY);
		ok(once !== modelRouteSurrogate("openai-completions", REAL_KEY), "each launch gets its own");
	});
});

function cloudRuntime(overrides: Partial<RuntimeDescriptor> = {}, api = "openai-responses"): RuntimeDescriptor {
	return {
		id: "openai",
		displayName: "OpenAI",
		kind: "http",
		tier: "cloud",
		apiFamily: "openai-responses",
		auth: "api-key",
		defaultCapabilities: { ...EMPTY_CAPABILITIES, chat: true, tools: true },
		synthesizeModel: (connection: ConnectionDescriptor) =>
			({ id: connection.defaultModel, provider: "openai", api, baseUrl: "https://api.example.test/v1" }) as never,
		...overrides,
	};
}

describe("process isolation admission", () => {
	const connection: ConnectionDescriptor = { id: "cloud", runtime: "openai", defaultModel: "m" };
	const facts = (runtime: RuntimeDescriptor, more: { localPlacement?: boolean; platform?: NodeJS.Platform } = {}) =>
		workerIsolationRefusal({
			connection: { connection, runtime, wireModelId: "m" },
			localPlacement: more.localPlacement ?? true,
			platform: more.platform ?? "linux",
		});

	it("admits a cloud HTTP target and names why every other launch is refused", () => {
		equal(facts(cloudRuntime()), null);
		match(facts(cloudRuntime(), { platform: "darwin" }) ?? "", /requires Linux bwrap; this host is darwin/u);
		match(facts(cloudRuntime({ id: "claude-sdk", kind: "sdk" })) ?? "", /SDK runtime that holds its own credential/u);
		match(facts(cloudRuntime({ kind: "subprocess" })) ?? "", /CLI peer/u);
		match(facts(cloudRuntime({ auth: "claude-cli" })) ?? "", /CLI peer/u);
		match(facts(cloudRuntime(), { localPlacement: false }) ?? "", /fleet node/u);
		match(facts(cloudRuntime({ tier: "local-native" })) ?? "", /residency control/u);
		match(facts(cloudRuntime({}, "google-generative-ai")) ?? "", /speaks google-generative-ai/u);
		match(facts(cloudRuntime({ auth: "none" })) ?? "", /needs no credential/u);
		const local = cloudRuntime({
			synthesizeModel: () => ({ api: "openai-completions", baseUrl: "http://10.0.0.5:8000/v1" }) as never,
		});
		match(facts(local) ?? "", /local or private address/u);
		for (const refusal of [facts(cloudRuntime({ kind: "sdk" })), facts(local)])
			match(refusal ?? "", /Set safety\.workerIsolation to children/u);
		const placed = (sandbox: { backend: "bwrap" | "none"; degraded?: string; networkIsolation?: string }) =>
			workerIsolationRefusal({
				connection: { connection, runtime: cloudRuntime(), wireModelId: "m" },
				localPlacement: true,
				sandbox,
				platform: "linux",
			});
		equal(placed({ backend: "bwrap" }), null);
		match(placed({ backend: "none" }) ?? "", /runs the worker under bwrap, and this launch has none/u);
		match(placed({ backend: "bwrap", degraded: "no seccomp" }) ?? "", /needs the seccomp baseline \(no seccomp\)/u);
		match(placed({ backend: "bwrap", networkIsolation: "no netns" }) ?? "", /needs a network namespace \(no netns\)/u);
	});
});

describe("isolated worker launch", () => {
	it("runs the worker under bwrap with only the route and the host proxy, no credential, and room to sandbox its children", async (t) => {
		const availability = sandboxAvailability();
		if (
			!availability.available ||
			availability.backend !== "bwrap" ||
			availability.degraded !== undefined ||
			sandboxNetworkIsolation(availability) !== null
		) {
			t.skip("bubblewrap with seccomp and network isolation is not available");
			return;
		}
		const scratch = realpathSync(mkdtempSync(join(tmpdir(), "pancode-isolated-worker-")));
		t.after(() => rmSync(scratch, { recursive: true, force: true }));
		const workspace = join(scratch, "workspace");
		mkdirSync(workspace);
		mkdirSync(pancodeConfigPath(), { recursive: true });
		const settingsFile = join(pancodeConfigPath(), "settings.yaml");
		writeFileSync(settingsFile, "version: 2\n# settings-secret\n");
		t.after(() => rmSync(settingsFile, { force: true }));
		const host = http.createServer((_request, response) => response.end("host-direct"));
		await new Promise<void>((resolve) => host.listen(0, "127.0.0.1", resolve));
		t.after(() => host.close());
		const hostPort = (host.address() as AddressInfo).port;
		const route = http.createServer((request, response) => response.end(`route ${request.url}`));
		const script = [
			"const http = require('node:http');",
			"const fs = require('node:fs');",
			"const { spawnSync } = require('node:child_process');",
			"const get = (url, options = {}) => new Promise((done) => { const q = http.request(url, { timeout: 5000, ...options }, (s) => { let b = ''; s.on('data', (d) => (b += d)); s.on('end', () => done(s.statusCode + ' ' + b)); }); q.on('connect', (s, socket) => { socket.destroy(); done(s.statusCode + ' connect'); }); q.on('error', (e) => done('error ' + e.code)); q.on('timeout', () => { q.destroy(); done('timeout'); }); q.end(); });",
			"(async () => {",
			"  const out = {};",
			"  out.route = await get('http://127.0.0.1:3129/v1/responses');",
			`  out.direct = await get('http://127.0.0.1:${hostPort}/');`,
			"  out.proxy = await get('http://127.0.0.1:3128/', { method: 'CONNECT', path: 'example.com:443', headers: { host: 'example.com:443' } });",
			"  out.fetchProxy = await get('http://127.0.0.1:3130/', { method: 'CONNECT', path: '10.0.0.1:80', headers: { host: '10.0.0.1:80' } });",
			"  out.env = Object.keys(process.env).filter((k) => /api_key|channel/i.test(k));",
			"  out.proxyEnv = process.env.HTTPS_PROXY;",
			`  try { out.settings = fs.readFileSync(${JSON.stringify(settingsFile)}, 'utf8'); } catch (e) { out.settings = e.code; }`,
			"  const nested = spawnSync('bwrap', ['--unshare-all', '--die-with-parent', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '/bin/echo', 'nested-ok']);",
			"  out.nested = String(nested.stdout).trim() || String(nested.stderr).trim();",
			"  process.stdout.write(JSON.stringify(out));",
			"})();",
		].join("\n");
		const policy: WorkerSandboxSpec = {
			version: WORKER_SANDBOX_SPEC_VERSION,
			mode: "required",
			writableRoots: [workspace],
			readOnlyPaths: [],
			gitWritablePaths: [],
			readableRoots: [workspace, pancodeConfigPath()],
			network: false,
		};
		const launch = planIsolatedWorkerLaunch({
			policy,
			command: [process.execPath, "-e", script],
			cwd: workspace,
			env: {
				...process.env,
				OPENAI_API_KEY: "sk-leak",
				HTTPS_PROXY: "http://proxy.corp.test:8080",
			},
			exposed: [dirname(dirname(process.execPath))],
			credentialEnv: ["OPENAI_API_KEY"],
			availability,
		});
		equal(launch.kind, "isolated", launch.kind === "refused" ? launch.message : "");
		if (launch.kind !== "isolated") return;
		deepEqual(launch.ports, [3128, 3129, 3130]);
		equal(launch.executable, availability.executable);
		const child = spawn(launch.file, launch.args, {
			cwd: workspace,
			env: launch.env,
			stdio: ["ignore", "pipe", "pipe", "ipc"],
			detached: true,
		});
		const handed: Server[] = [];
		const session = serveIsolatedWorker(child, policy, (listener) => {
			handed.push(listener);
			listener.on("connection", (socket) => route.emit("connection", socket));
		});
		let stdout = "";
		let stderr = "";
		child.stdout?.on("data", (chunk) => (stdout += chunk));
		child.stderr?.on("data", (chunk) => (stderr += chunk));
		const code = await new Promise((resolve) => child.once("close", resolve));
		for (const listener of handed) listener.close();
		route.close();
		equal(code, 0, stderr);
		const out = JSON.parse(stdout) as Record<string, unknown>;
		equal(out.route, "200 route /v1/responses");
		equal(out.direct, "error ECONNREFUSED");
		match(String(out.proxy), /^403 /u);
		match(String(out.fetchProxy), /^403 /u);
		deepEqual(out.env, []);
		equal(out.proxyEnv, "http://127.0.0.1:3128");
		ok(out.settings !== "version: 2\n# settings-secret\n", "the settings file is masked");
		equal(out.nested, "nested-ok");
		equal(session.egressReceipts().length > 0, true);
	});
});

describe("typed web_fetch under process isolation", () => {
	it("tunnels every hop by name through the host's fetch proxy and refuses a private literal itself", async (t) => {
		const origin = http.createServer((request, response) => {
			if (request.url === "/start") response.writeHead(302, { location: "/end" }).end();
			else response.end(`fetched ${request.headers.host}`);
		});
		await new Promise<void>((resolve) => origin.listen(0, "127.0.0.1", resolve));
		t.after(() => origin.close());
		const originPort = (origin.address() as AddressInfo).port;
		const connects: string[] = [];
		const proxy = http.createServer();
		proxy.on("connect", (request: http.IncomingMessage, socket: import("node:net").Socket, head: Buffer) => {
			connects.push(request.url ?? "");
			if (request.url?.startsWith("denied.test")) {
				socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
				return;
			}
			const upstream = connect(originPort, "127.0.0.1", () => {
				socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
				upstream.write(head);
				upstream.pipe(socket);
				socket.pipe(upstream);
			});
		});
		await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
		t.after(() => proxy.close());
		t.after(() => routeWebFetchThroughHost(null));
		routeWebFetchThroughHost((proxy.address() as AddressInfo).port);
		// fetch.test resolves nowhere: only the proxy, given the name, can reach it.
		const response = await fetchWebUrl(`http://fetch.test:${originPort}/start`);
		equal(await response.text(), `fetched fetch.test:${originPort}`);
		deepEqual(connects, [`fetch.test:${originPort}`, `fetch.test:${originPort}`]);
		await rejects(fetchWebUrl("http://10.0.0.1/"), /WEB_FETCH_PRIVATE_NETWORK: .*public addresses only/u);
		await rejects(
			fetchWebUrl(`http://denied.test:${originPort}/`),
			/WEB_FETCH_PRIVATE_NETWORK: the host refused denied\.test/u,
		);
		equal(connects.length, 3);
		throws(() => routeWebFetchThroughHost(0), /invalid fetch proxy port/u);
	});
});

describe("dispatch under process isolation", () => {
	// File-level pancodeHome already isolates PANCODE_* state for the suite; calling isolateDispatchState here would
	// deadlock on isolatePancodeEnv's process-wide lock.
	function bundleWith(
		runtime: RuntimeDescriptor,
		spawned: (spec: unknown, options?: SpawnOptions) => SpawnedWorker,
		tweak: (settings: typeof DEFAULT_SETTINGS) => void = () => {},
	) {
		const settings = structuredClone(DEFAULT_SETTINGS);
		tweak(settings);
		settings.fleet.retry.maxRetries = 0;
		settings.safety.workerIsolation = "process";
		settings.connections = [
			{ id: "cloud", runtime: runtime.id, defaultModel: "m", auth: { headers: { "X-Secret-Org": "org-secret" } } },
		];
		settings.fleet.default.connection = "cloud";
		settings.fleet.default.model = "m";
		const base = dispatchStubContext({ settings, runtime });
		const baseProviders = base.getContract("providers") as ProvidersContract;
		const providers: ProvidersContract = {
			...baseProviders,
			auth: {
				...baseProviders.auth,
				resolveForConnection: async () => ({
					providerId: runtime.id,
					available: true,
					credentialType: "api_key",
					source: "stored-api-key",
					detail: null,
					apiKey: REAL_KEY,
				}),
			},
		};
		const ctx = {
			...base,
			getContract: ((name: string) =>
				name === "providers" ? providers : base.getContract(name as never)) as typeof base.getContract,
		};
		return makeDispatchBundle(ctx, { heartbeatIntervalMs: 3_600_000, spawnWorker: spawned as never });
	}

	it("launches with a route and a surrogate, no credential, and closes the route when the worker exits", async () => {
		let spec: Record<string, unknown> | null = null;
		let isolation: SpawnOptions["isolation"];
		let exit: (value: { exitCode: number; signal: null }) => void = () => {};
		const bundle = bundleWith(
			cloudRuntime(),
			(built, options) => {
				spec = JSON.parse(JSON.stringify(built)) as Record<string, unknown>;
				isolation = options?.isolation;
				return {
					pid: null,
					promise: new Promise((resolve) => {
						exit = resolve;
					}),
					heartbeatAt: { current: Date.now(), monotonic: performance.now() },
					abort: () => {},
					send: () => true,
					events: (async function* () {
						yield { type: "message_end", message: { role: "assistant", stopReason: "stop", content: "done" } };
					})(),
				};
			},
			(settings) => {
				settings.safety.egress.workers = { mode: "proxied", allow: ["a.test:443"], presets: [] };
				settings.safety.egress.upstreamProxy = UPSTREAM_PROXY;
			},
		);
		await bundle.extension.start();
		try {
			const run = await bundle.contract.dispatch({
				agentId: "coder",
				executionRole: "builder",
				readOnly: true,
				task: "look",
				requestOrigin: "user",
			});
			const launched = spec as Record<string, unknown> | null;
			ok(launched);
			const parsed = parseWorkerSpec(launched);
			ok(parsed.modelRoute);
			equal(parsed.modelRoute.origin, "https://api.example.test");
			equal(parsed.modelRoute.route, "http://127.0.0.1:3129");
			equal(parsed.apiKey, undefined);
			equal(parsed.authProfile, undefined);
			equal(parsed.connection.auth?.headers, undefined);
			const serialized = JSON.stringify(launched);
			ok(!serialized.includes(REAL_KEY) && !serialized.includes("org-secret"), "no credential crosses to the worker");
			// The launch runs under bwrap with the run's child policy; the route is served on the listener it hands over.
			ok(isolation);
			equal(isolation.policy.network, parsed.sandbox?.network);
			// What the worker itself receives: its children chained to the host's proxy, which alone holds the operator's.
			deepEqual(isolation.policy.egress, { origins: ["a.test:443"], upstreamProxy: UPSTREAM_PROXY });
			const chained = isolatedChildPolicy(isolation.policy);
			const { egress: _egress, ...ungranted } = isolation.policy;
			const open = isolatedChildPolicy(ungranted);
			deepEqual(chained.egress, { origins: ["a.test:443"], upstreamProxy: "http://127.0.0.1:3128" });
			deepEqual(open.egress, { origins: [], open: true, upstreamProxy: "http://127.0.0.1:3128" });
			equal(isolatedChildPolicy({ ...isolation.policy, network: false }).egress, undefined);
			for (const sandbox of [chained, open]) {
				const routed = parseWorkerSpec({ ...launched, sandbox, isolatedSandbox: { executable: "/usr/bin/bwrap" } });
				equal(routed.isolatedSandbox?.executable, "/usr/bin/bwrap");
				ok(!JSON.stringify(routed).includes("proxy-secret"));
			}
			const { modelRoute: _route, ...unrouted } = launched;
			const unroutedSpec = { ...unrouted, isolatedSandbox: { executable: "/usr/bin/bwrap" } };
			throws(() => parseWorkerSpec(unroutedSpec), /isolatedSandbox needs WorkerSpec.modelRoute/u);
			const listener = createServer().listen(0, "127.0.0.1");
			await new Promise((resolve) => listener.once("listening", resolve));
			isolation.serveModelRoute(listener);
			const port = (listener.address() as AddressInfo).port;
			equal((await call(port, { headers: { authorization: "Bearer wrong" } })).status, 401);
			exit({ exitCode: 0, signal: null });
			await run.finalPromise;
			await rejects(call(port, { headers: { authorization: "Bearer wrong" } }), /ECONNREFUSED|ECONNRESET|socket hang up/u);
		} finally {
			exit({ exitCode: 0, signal: null });
			await bundle.extension.stop?.();
		}
	});

	it("refuses an SDK runtime before any worker starts", async () => {
		let spawned = 0;
		const bundle = bundleWith(cloudRuntime({ id: "claude-sdk", kind: "sdk" }), () => {
			spawned += 1;
			throw new Error("must not spawn");
		});
		await bundle.extension.start();
		try {
			await rejects(async () => {
				const run = await bundle.contract.dispatch({
					agentId: "coder",
					executionRole: "builder",
					readOnly: true,
					task: "look",
					requestOrigin: "user",
				});
				await run.finalPromise;
			}, /worker isolation unsupported: claude-sdk is an SDK runtime/u);
			equal(spawned, 0);
		} finally {
			await bundle.extension.stop?.();
		}
	});
});
