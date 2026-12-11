// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert, { deepStrictEqual, match, ok, strictEqual } from "node:assert/strict";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { TestContext } from "node:test";
import { test } from "node:test";
import type { ConfigureWizardHost } from "../../src/cli/configure-host.js";
import { parseSetupFile } from "../../src/cli/configure-import.js";
import { runClaudeSdkStep, runCopilotStep } from "../../src/cli/configure-onboarding-connection.js";
import type { Wizard } from "../../src/cli/configure-onboarding-state.js";
import { createInstallPresenter } from "../../src/cli/install-presenter.js";
import { readSettings, updateSettings } from "../../src/core/config.js";
import { HEADLESS_PERMISSION_DENIED_REASON } from "../../src/core/headless-permission.js";
import { initializePancodeHome } from "../../src/core/init.js";
import { ToolNames } from "../../src/core/tool-names.js";
import { pancodeStateDir } from "../../src/core/xdg.js";
import { getRuntimeRegistry } from "../../src/domains/providers/registry.js";
import { registerBuiltinRuntimes } from "../../src/domains/providers/runtimes/builtins.js";
import type { ActionClass } from "../../src/domains/safety/action-classifier.js";
import { evaluateAdmission } from "../../src/domains/safety/admission.js";
import type { SafetyJudgeConfig } from "../../src/domains/safety/safety-judge.js";
import { createSafetyJudge } from "../../src/domains/safety/safety-judge.js";
import { stripTerminalSequences } from "../../src/engine/tui.js";
import { createWorkerSafety } from "../../src/engine/worker-tools.js";
import { createPermissionOverlayBody } from "../../src/interactive/permission-overlay.js";
import { admissionAutonomy } from "../../src/lib/autonomy/autonomy.js";
import { mainApprovalRequestView } from "../../src/session-control/approval-request-facts.js";
import { configurePancodeApplyRefusal, createConfigurePancodeTool } from "../../src/tools/configure-pancode.js";
import type { RegistryVerdict } from "../../src/tools/registry/contract.js";
import { createRegistry } from "../../src/tools/registry.js";
import type { ToolResult } from "../../src/tools/tool-spec.js";
import { writeTool } from "../../src/tools/write.js";
import { isolatePancodeEnv, isolatePancodeEnvForTest } from "../harness/scratch-env.js";

const LAB = `notes: The lab gateway. Ask Ana for a key.
connections:
  - id: lab
    runtime: litellm
    url: https://llm.lab.example.edu
    defaultModel: qwen3-coder
    auth:
      apiKeyEnvVar: LAB_API_KEY
chat:
  connection: lab
fleet:
  connection: lab
`;

function capture() {
	const out = new PassThrough();
	let text = "";
	out.on("data", (chunk) => {
		text += String(chunk);
	});
	return { out, text: () => text };
}

test("a setup file accepts targets and defaults, and refuses a secret or a trust key by name", () => {
	registerBuiltinRuntimes(getRuntimeRegistry());
	const parsed = parseSetupFile(LAB);
	assert.ok(parsed.ok);
	assert.equal(parsed.file.connections[0]?.auth?.apiKeyEnvVar, "LAB_API_KEY");
	assert.deepEqual(parsed.file.chat, { connection: "lab" });

	const refused = parseSetupFile(`connections:
  - id: lab
    runtime: litellm
    url: https://llm.lab.example.edu
    trustedUnmediated: true
    auth:
      apiKey: sk-inline
safety:
  yolo: true
`);
	assert.ok(!refused.ok);
	const errors = refused.errors.join("\n");
	for (const key of ["connections[0].auth.apiKey", "connections[0].trustedUnmediated", "safety"])
		assert.ok(errors.includes(key), errors);
});

function fakeWizard(picks: ReadonlyArray<number>) {
	const prompts: Array<{ heading: string[]; choices: Array<{ label: string }> }> = [];
	const out = capture();
	let cursor = 0;
	const select: ConfigureWizardHost["select"] = async (options) => {
		const heading = typeof options.heading === "string" ? [options.heading] : [...(options.heading ?? [])];
		prompts.push({ heading, choices: options.choices.map((c) => ({ label: c.label })) });
		const idx = picks[cursor++];
		if (idx === undefined) return { kind: "quit" };
		const choice = options.choices[idx];
		if (!choice) throw new Error(`Choice ${idx} out of range`);
		return { kind: "selected", value: choice.value };
	};
	const text: ConfigureWizardHost["text"] = async () => ({ kind: "back" });
	const host: ConfigureWizardHost = {
		select,
		text,
		report: () => {},
		clearMessages: () => {},
		cancelled: () => false,
		signal: new AbortController().signal,
		dismissPrompt: () => {},
	};
	const wizard: Wizard = {
		goingBack: false,
		select,
		text,
		host,
		streams: { in: new PassThrough(), out: out.out },
		presenter: createInstallPresenter({ stream: out.out, plain: true }),
		rail: "",
		input: new PassThrough() as unknown as NodeJS.ReadStream,
		output: out.out as unknown as NodeJS.WriteStream,
		startsChat: false,
		answer: () => {},
		sendTest: null,
		refusalShown: false,
	};
	return { wizard, prompts, output: out.text };
}

test("SDK components use one-confirm install and connect in CLI and GUI wizard, returning back when declined", async (t) => {
	await isolatePancodeEnvForTest(t, "pancode-onboard-sdk-confirm-");
	initializePancodeHome();
	registerBuiltinRuntimes(getRuntimeRegistry());

	const missing = (id: "copilot-sdk" | "claude-sdk") => ({
		id,
		state: "missing" as const,
		command: `pancode programs install ${id}`,
	});

	// Copilot: decline ("Not now" = index 1) installs nothing and returns back.
	let copilotPrepared = 0;
	const copilotDecline = fakeWizard([1]);
	assert.equal(
		await runCopilotStep(
			copilotDecline.wizard,
			async () => {
				copilotPrepared += 1;
				return { ok: true, account: { login: "octo", host: "https://github.com" } };
			},
			{ inspectComponent: missing },
		),
		"back",
	);
	assert.equal(copilotPrepared, 0);
	assert.equal(copilotDecline.prompts.length, 1);
	assert.ok(
		copilotDecline.prompts[0]?.heading.some((line) => line.includes("Install Copilot SDK component and connect")),
	);

	// Copilot: confirm ("Install and connect" = index 0) runs install + connect in one step with confirm=true.
	let copilotConfirmAnswered: boolean | undefined;
	const copilotAccept = fakeWizard([0]);
	assert.equal(
		await runCopilotStep(
			copilotAccept.wizard,
			async (io) => {
				copilotConfirmAnswered = await io.confirm?.("ignored duplicate prompt");
				return { ok: true, account: { login: "octo", host: "https://github.com" } };
			},
			{ inspectComponent: missing },
		),
		"next",
	);
	assert.equal(copilotConfirmAnswered, true);
	assert.equal(copilotAccept.prompts.length, 1);

	// Claude: confirm ("Install and connect" = index 0) installs through ensureSdk in one confirm; decline returns back.
	let claudeEnsured = 0;
	const claudeDecline = fakeWizard([1]);
	assert.equal(
		await runClaudeSdkStep(claudeDecline.wizard, undefined, {
			inspectComponent: missing,
			ensureSdk: async () => {
				claudeEnsured += 1;
			},
		}),
		"back",
	);
	assert.equal(claudeEnsured, 0);

	const claudeAccept = fakeWizard([0]);
	assert.equal(
		await runClaudeSdkStep(claudeAccept.wizard, undefined, {
			inspectComponent: missing,
			ensureSdk: async (opts) => {
				claudeEnsured += 1;
				assert.equal(await opts?.confirm?.("ignored duplicate prompt"), true);
			},
		}),
		"next",
	);
	assert.equal(claudeEnsured, 1);
	assert.equal(claudeAccept.prompts.length, 1);
	assert.ok(claudeAccept.prompts[0]?.heading.some((line) => line.includes("Install Claude SDK component and connect")));

	// Already installed: neither step prompts or auto-approves an unconfirmed install.
	const installed = (id: "copilot-sdk" | "claude-sdk") => ({
		id,
		state: "installed" as const,
		path: "/fake",
		command: `pancode programs install ${id}`,
	});
	const noConfirmCopilot = fakeWizard([]);
	assert.equal(
		await runCopilotStep(
			noConfirmCopilot.wizard,
			async (io) => {
				assert.equal(await io.confirm?.("must not auto-confirm"), false);
				return { ok: true, account: { login: "octo", host: "https://github.com" } };
			},
			{ inspectComponent: installed },
		),
		"next",
	);
	assert.equal(noConfirmCopilot.prompts.length, 0);
	const noConfirmClaude = fakeWizard([]);
	assert.equal(
		await runClaudeSdkStep(noConfirmClaude.wizard, undefined, {
			inspectComponent: installed,
			ensureSdk: async (opts) => {
				assert.equal(opts?.confirm, undefined);
			},
		}),
		"next",
	);
	assert.equal(noConfirmClaude.prompts.length, 0);
});

async function scratchProject(t: TestContext, prefix: string) {
	const env = await isolatePancodeEnv(prefix);
	const previousCwd = process.cwd();
	const workspace = join(env.dir, "ws");
	mkdirSync(join(workspace, ".pancode"), { recursive: true });
	process.chdir(workspace);
	t.after(() => {
		process.chdir(previousCwd);
		env.restore();
	});
	return workspace;
}

function settingsRegistry(cwd: string, autonomy: "default" | "yolo" = "default") {
	return createRegistry({ safety: createWorkerSafety({ cwd }), autonomy: () => autonomy });
}

const attended = { interactive: true, getAutonomy: () => "default" as const };

function outputOf(verdict: RegistryVerdict): string {
	return verdict.kind === "ok" && verdict.result.kind === "ok" ? verdict.result.output : JSON.stringify(verdict);
}

async function settledWithin(verdict: Promise<RegistryVerdict>, ms: number): Promise<RegistryVerdict | "pending"> {
	let timer: NodeJS.Timeout | undefined;
	const pending = new Promise<"pending">((resolve) => {
		timer = setTimeout(() => resolve("pending"), ms);
	});
	try {
		return await Promise.race([verdict, pending]);
	} finally {
		clearTimeout(timer);
	}
}

function proposalOf(preview: ToolResult | RegistryVerdict): string {
	const diagnostic = `preview omitted proposal id: ${JSON.stringify(preview)}`;
	ok(preview.kind === "ok", diagnostic);
	const result = "result" in preview ? preview.result : preview;
	const id = result.kind === "ok" && /proposalId="([^"]+)"/.exec(result.output)?.[1];
	ok(id, diagnostic);
	return id;
}

test("configure_pancode rejects stale proposals and sensitive paths, and a canceled card saves nothing", async (t) => {
	const env = await isolatePancodeEnvForTest(t, "pancode-configure-refusal-");
	const tool = createConfigurePancodeTool(attended);
	for (const path of [
		"connections",
		"safety.mode",
		"fleet.permissions.default",
		"integrations.github",
		"telemetry.consent",
	]) {
		strictEqual((await tool.run({ action: "preview", path, value: "[]" })).kind, "error", path);
	}
	const preview = await tool.run({ action: "preview", path: "fleet.concurrency", value: "4" });
	const proposalId = proposalOf(preview);
	updateSettings((settings) => {
		settings.fleet.concurrency = 4;
		return settings;
	});
	strictEqual((await tool.run({ action: "apply", proposalId })).kind, "error");
	const h = createApprovalHarness(env.dir);
	h.cancelOnce();
	const next = await h.invoke({ action: "preview", path: "fleet.concurrency", value: "2" });
	const canceled = await h.invoke({ action: "apply", proposalId: proposalOf(next) });
	strictEqual(h.asks(), 1);
	ok(canceled.kind !== "ok", JSON.stringify(canceled));
	strictEqual(readSettings().fleet.concurrency, 4);
});

test("configure_pancode refuses autonomy at both levels, including padded values and apply", async (t) => {
	await isolatePancodeEnvForTest(t, "pancode-configure-autonomy-refusal-");
	for (const level of ["default", "yolo"] as const) {
		const tool = createConfigurePancodeTool({ interactive: true, getAutonomy: () => level });
		for (const value of ["default", "yolo", " yolo "]) {
			const refusal = await tool.run({ action: "preview", path: "safety.autonomy", value });
			strictEqual(refusal.kind, "error");
			ok(
				refusal.kind === "error" && /autonomy.*operator.*\/settings.*pancode configure.*--autonomy/u.test(refusal.message),
			);
		}
		const apply = await tool.run({ action: "apply", path: "safety.autonomy", value: "yolo", proposalId: "unknown" });
		strictEqual(apply.kind, "error");
		ok(apply.kind === "error" && /autonomy.*operator/u.test(apply.message));
	}
	strictEqual(readSettings().safety.autonomy, "default");
});

test("headless and read-only configure_pancode only propose, while attended default and yolo can ask to apply", async (t) => {
	const env = await isolatePancodeEnvForTest(t, "pancode-configure-propose-only-");
	for (const [context, expected] of [
		[{ autonomy: "default", interactive: true, readOnly: false }, null],
		[{ autonomy: "yolo", interactive: true, readOnly: false }, null],
		[{ autonomy: "default", interactive: false, readOnly: false }, /headless/],
		[{ autonomy: "yolo", interactive: false, readOnly: false }, /headless/],
		[{ autonomy: "default", interactive: true, readOnly: true }, /read-only/],
		[{ autonomy: "yolo", interactive: true, readOnly: true }, /read-only/],
		[{ autonomy: undefined, interactive: true, readOnly: false }, /unknown/],
	] as const) {
		const refusal = configurePancodeApplyRefusal(context);
		if (expected === null) strictEqual(refusal, null);
		else match(refusal ?? "", expected);
	}
	const proposeOnly = async (verdict: Promise<RegistryVerdict>) => {
		const text = outputOf(await verdict);
		match(text, /not applied/);
		match(text, /fleet\.concurrency: auto → 4/);
		match(text, /Operator steps: .*\/settings/);
		ok(!/proposalId=/.test(text), text);
	};
	const headlessDefault = settingsRegistry(env.dir);
	headlessDefault.register(createConfigurePancodeTool({ interactive: false, getAutonomy: () => "default" }));
	const headlessYolo = createRegistry({
		safety: createWorkerSafety({ cwd: env.dir }),
		autonomy: () => "yolo",
		scratchRoots: () => [],
		operatorAttends: () => false,
	});
	headlessYolo.register(createConfigurePancodeTool({ interactive: false, getAutonomy: () => "yolo" }));
	const attendedRegistry = settingsRegistry(env.dir);
	attendedRegistry.register(createConfigurePancodeTool(attended));
	let asked = 0;
	for (const registry of [headlessDefault, headlessYolo, attendedRegistry]) {
		registry.onPermissionRequired(() => {
			asked += 1;
			registry.cancelParkedCalls(HEADLESS_PERMISSION_DENIED_REASON);
		});
	}
	const preview = {
		tool: ToolNames.ConfigurePancode,
		args: { action: "preview", path: "fleet.concurrency", value: "4" },
	};
	const apply = { tool: ToolNames.ConfigurePancode, args: { action: "apply", proposalId: "any" } };
	const readOnly = { turnConstraints: { readOnly: true as const } };
	for (const [registry, options] of [
		[headlessDefault, undefined],
		[headlessYolo, undefined],
		[attendedRegistry, readOnly],
	] as const) {
		await proposeOnly(registry.invoke(preview, options));
		const verdict = await registry.invoke(apply, options);
		ok(verdict.kind !== "ok" || verdict.result.kind !== "ok", JSON.stringify(verdict));
	}
	strictEqual(asked, 0);
	strictEqual(readSettings().fleet.concurrency, "auto");
	ok(!existsSync(join(pancodeStateDir(), "settings-changes.jsonl")));
});

test("configure_pancode apply parks on the operator card in both contained and unconfined yolo, and denies when unattended", async (t) => {
	const env = await isolatePancodeEnvForTest(t, "pancode-configure-yolo-card-");
	const judgeConfig: SafetyJudgeConfig = {
		enabled: true,
		connection: "local",
		model: "m",
		environment: [],
		allow: [],
		deny: [],
	};
	let judgeCalls = 0;
	const judge = createSafetyJudge({
		config: () => judgeConfig,
		complete: async () => {
			judgeCalls += 1;
			return { text: JSON.stringify({ verdict: "allow", rule: "operator-named", reason: "asked" }) };
		},
		operatorMessages: () => ["set fleet concurrency to 4"],
		session: () => "session-yolo",
		consequences: () => [],
	});
	const makeYoloRegistry = (confinement: "contained" | "unconfined", operatorAttends: boolean) => {
		const registry = createRegistry({
			safety: createWorkerSafety({ cwd: env.dir }),
			autonomy: () => admissionAutonomy("yolo", confinement),
			scratchRoots: () => [],
			unattendedAsks: () => confinement === "contained",
			operatorAttends: () => operatorAttends,
			safetyJudge: judge,
		});
		registry.register(createConfigurePancodeTool({ interactive: true, getAutonomy: () => "yolo" }));
		const asked: Array<{ actionClass: ActionClass; requestId: string }> = [];
		registry.onPermissionRequired((_call, decision, meta) => {
			asked.push({ actionClass: decision.classification.actionClass, requestId: meta.requestId });
		});
		const invoke = (args: Record<string, unknown>) => registry.invoke({ tool: ToolNames.ConfigurePancode, args });
		return {
			registry,
			asked,
			preview: (value: string) => invoke({ action: "preview", path: "fleet.concurrency", value }),
			apply: (preview: RegistryVerdict) => invoke({ action: "apply", proposalId: proposalOf(preview) }),
		};
	};
	for (const confinement of ["contained", "unconfined"] as const) {
		updateSettings((settings) => {
			settings.fleet.concurrency = "auto";
			return settings;
		});
		const { registry, asked, preview, apply } = makeYoloRegistry(confinement, true);
		const pending = apply(await preview("4"));
		strictEqual(await settledWithin(pending, 50), "pending", `${confinement} yolo must park for approval`);
		deepStrictEqual([asked.length, judgeCalls, readSettings().fleet.concurrency], [1, 0, "auto"], confinement);
		await registry.resumeParkedCalls({
			actionClass: asked[0]?.actionClass as ActionClass,
			requestId: asked[0]?.requestId as string,
			requestedBy: "contract-operator",
		});
		strictEqual((await pending).kind, "ok", confinement);
		strictEqual(readSettings().fleet.concurrency, 4, confinement);
	}
	// Unattended contained yolo auto-denies without showing a card.
	const unattended = makeYoloRegistry("contained", false);
	const denied = await unattended.apply(await unattended.preview("2"));
	deepStrictEqual([denied.kind, unattended.asked.length, readSettings().fleet.concurrency], ["blocked", 0, 4]);
});

test("unconfined yolo asks for project settings, mcp.yaml and hooks.yaml while workers hard-deny them", async (t) => {
	const workspace = await scratchProject(t, "pancode-project-config-safety-");
	const safety = createWorkerSafety({ cwd: workspace });
	const unconfined = createRegistry({
		safety,
		autonomy: () => "yolo",
		scratchRoots: () => [],
		operatorAttends: () => true,
	});
	unconfined.register(writeTool);
	let parks = 0;
	unconfined.onPermissionRequired((_call, _decision, meta) => {
		parks += 1;
		unconfined.cancelParkedCall(meta.requestId, "operator denied", { denied: true });
	});
	const assertWorkerDenied = (
		effect: { tool: string; args: Record<string, unknown> },
		label: string,
		confirmationRuleId?: string,
	) => {
		for (const workerAutonomy of [undefined, "yolo"] as const) {
			const disposition = evaluateAdmission({
				principal: "worker",
				effects: [effect],
				safety,
				...(confirmationRuleId !== undefined ? { confirmationRuleId } : {}),
				...(workerAutonomy !== undefined ? { workerExecuteAutonomy: workerAutonomy } : {}),
			});
			strictEqual(disposition.kind, "deny", `worker (${workerAutonomy ?? "default"}) must hard-deny ${label}`);
			if (disposition.kind === "deny") strictEqual(disposition.code, "safety_net");
		}
	};
	for (const rel of [
		".pancode/settings.yaml",
		".pancode/settings.local.yaml",
		".pancode/mcp.yaml",
		".pancode/hooks.yaml",
		".pancode/hooks.local.yaml",
	]) {
		const before = parks;
		const call = { tool: ToolNames.Write, args: { path: rel, content: "version: 1\n" } };
		strictEqual((await unconfined.invoke(call)).kind, "blocked", rel);
		strictEqual(parks, before + 1, `${rel} must park on unconfined yolo`);
		ok(!existsSync(join(workspace, rel)), `${rel} must not be written when denied`);
		assertWorkerDenied(call, rel);
	}
	for (const ruleId of ["pancode-settings", "fleet-routing-settings"] as const) {
		assertWorkerDenied({ tool: ToolNames.ConfigurePancode, args: { action: "apply", proposalId: "p" } }, ruleId, ruleId);
	}
});

function seedGateway(defaultModel: string) {
	updateSettings((settings) => {
		settings.connections = [
			{
				id: "gw",
				runtime: "openai-compat",
				url: "http://192.0.2.1:4000/v1",
				defaultModel,
				pricing: "free",
				auth: { apiKeyEnvVar: "OLD_KEY" },
			},
		];
		return settings;
	});
}

test("configure_pancode sets a connection's routing fields, keeps the rest, and never takes a credential", async (t) => {
	await isolatePancodeEnvForTest(t, "pancode-configure-target-");
	seedGateway("old");
	const tool = createConfigurePancodeTool(attended);
	const refused: Array<[string, string, RegExp]> = [
		["connections.gw", JSON.stringify({ auth: { apiKey: "sk-live-123" } }), /never stores credentials/],
		["connections.gw", JSON.stringify({ trustedUnmediated: true }), /cannot set connections\.gw\.trustedUnmediated/],
		["connections.gw", JSON.stringify({ auth: { apiKeyEnvVar: "sk-live-123" } }), /NAME of an environment variable/],
		["connections.gw", JSON.stringify({ url: "http://user:pw@host:4000" }), /must not carry credentials/],
		["connections.gw", JSON.stringify({ url: "http://host:4000/v1?api_key=x" }), /key or token/],
		["connections.new", JSON.stringify({ url: "http://host:4000" }), /needs a runtime/],
		["connections.new", JSON.stringify({ runtime: "no-such-runtime" }), /unknown runtime/],
		["connections.gw.url", JSON.stringify({ url: "http://host:4000" }), /names no connection/],
	];
	for (const [path, value, expected] of refused) {
		const result = await tool.run({ action: "preview", path, value });
		ok(result.kind === "error" && expected.test(result.message), `${path} ${value}: ${JSON.stringify(result)}`);
	}
	const preview = await tool.run({
		action: "preview",
		path: "connections.gw",
		value: JSON.stringify({ defaultModel: "node-a/qwen", auth: { apiKeyEnvVar: "LITELLM_API_KEY" } }),
	});
	const text = preview.kind === "ok" ? preview.output : "";
	match(text, /defaultModel: old → node-a\/qwen/);
	match(text, /apiKeyEnvVar: OLD_KEY → LITELLM_API_KEY/);
	const proposalId = proposalOf(preview);
	strictEqual((await tool.run({ action: "apply", proposalId })).kind, "ok");
	const saved = readSettings().connections.find((connection) => connection.id === "gw");
	strictEqual(saved?.defaultModel, "node-a/qwen");
	strictEqual(saved?.auth?.apiKeyEnvVar, "LITELLM_API_KEY");
	strictEqual(saved?.pricing, "free");
	strictEqual(saved?.url, "http://192.0.2.1:4000/v1");
	const headless = createConfigurePancodeTool({ interactive: false, getAutonomy: () => "default" });
	const added = await headless.run({
		action: "preview",
		path: "connections.lab",
		value: JSON.stringify({ runtime: "openai-compat", url: "http://192.0.2.9:8000/v1", defaultModel: "m" }),
	});
	match(
		added.kind === "ok" ? added.output : "",
		/pancode configure --id lab --runtime openai-compat --url http:\/\/192\.0\.2\.9:8000\/v1/,
	);
	strictEqual(readSettings().connections.length, 1);
});

function createApprovalHarness(cwd: string) {
	const registry = settingsRegistry(cwd);
	registry.register(createConfigurePancodeTool(attended));
	type Card = { detail: string; card: string; terms: () => string };
	let pending: (Card & { actionClass: ActionClass; requestId: string }) | null = null;
	let cancelNext = false;
	let askCount = 0;
	registry.onPermissionRequired((call, decision, meta) => {
		askCount += 1;
		if (cancelNext) {
			cancelNext = false;
			registry.cancelParkedCalls("operator canceled");
			return;
		}
		const view = mainApprovalRequestView(call, decision, meta, "default", undefined);
		const body = createPermissionOverlayBody(view);
		const render = () => body.render(120).map(stripTerminalSequences).join("\n");
		pending = {
			actionClass: decision.classification.actionClass,
			requestId: meta.requestId,
			detail: decision.kind === "ask" ? decision.rejection.detail : "",
			card: render(),
			terms() {
				body.toggleTerms();
				return render();
			},
		};
	});
	return {
		registry,
		asks: () => askCount,
		cancelOnce: () => {
			cancelNext = true;
		},
		invoke: (args: Record<string, unknown>) => registry.invoke({ tool: ToolNames.ConfigurePancode, args }),
		async approve(verdictPromise: Promise<RegistryVerdict>, beforeApprove?: (ask: Card) => void) {
			strictEqual(await settledWithin(verdictPromise, 50), "pending");
			ok(pending);
			const ask = pending;
			pending = null;
			beforeApprove?.(ask);
			await registry.resumeParkedCalls({
				actionClass: ask.actionClass,
				requestId: ask.requestId,
				requestedBy: "contract-operator",
			});
			return { verdict: await verdictPromise, detail: ask.detail, card: ask.card };
		},
	};
}
