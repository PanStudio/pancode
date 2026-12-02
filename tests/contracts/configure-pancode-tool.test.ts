// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, ok, strictEqual } from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { readSettings, updateSettings } from "../../src/core/config.js";
import { HEADLESS_PERMISSION_DENIED_REASON } from "../../src/core/headless-permission.js";
import { ToolNames } from "../../src/core/tool-names.js";
import { pancodeStateDir } from "../../src/core/xdg.js";
import type { ActionClass } from "../../src/domains/safety/action-classifier.js";
import { evaluateAdmission } from "../../src/domains/safety/admission.js";
import { createSafetyJudge, type SafetyJudgeConfig } from "../../src/domains/safety/safety-judge.js";
import { stripTerminalSequences } from "../../src/engine/tui.js";
import { createWorkerSafety } from "../../src/engine/worker-tools.js";
import { createPermissionOverlayBody } from "../../src/interactive/permission-overlay.js";
import { admissionAutonomy } from "../../src/lib/autonomy/autonomy.js";
import { mainApprovalRequestView } from "../../src/session-control/approval-request-facts.js";
import { configurePancodeApplyRefusal, createConfigurePancodeTool } from "../../src/tools/configure-pancode.js";
import type { RegistryVerdict } from "../../src/tools/registry/contract.js";
import { createRegistry } from "../../src/tools/registry.js";
import { writeTool } from "../../src/tools/write.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";

function yoloRegistry(cwd: string) {
	return createRegistry({ safety: createWorkerSafety({ cwd }), autonomy: () => "yolo" });
}

function defaultRegistry(cwd: string) {
	return createRegistry({ safety: createWorkerSafety({ cwd }), autonomy: () => "default" });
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

function proposalOf(verdict: RegistryVerdict): string {
	const output = verdict.kind === "ok" && verdict.result.kind === "ok" ? verdict.result.output : "";
	const id = /proposalId="([^"]+)"/.exec(output)?.[1];
	if (!id) throw new Error(`preview omitted proposal id: ${JSON.stringify(verdict)}`);
	return id;
}

test("configure_pancode previews an exact change, applies it once and logs the save", async (t) => {
	const env = await isolatePancodeEnv("pancode-configure-preview-");
	t.after(() => env.restore());
	const tool = createConfigurePancodeTool(attended);
	strictEqual(tool.name, ToolNames.ConfigurePancode);
	const preview = await tool.run({ action: "preview", path: "chat.thinkingLevel", value: "high" }, { sessionId: "s-1" });
	match(preview.kind === "ok" ? preview.output : "", /chat\.thinkingLevel: low → high/);
	match(
		preview.kind === "ok" ? preview.output : "",
		/\n\nGuidance:\n[\s\S]*profile map first, then the binding map[\s\S]*effect\ntiming/,
	);
	strictEqual(readSettings().chat.thinkingLevel, "low");
	const proposalId = /proposalId="([^"]+)"/.exec(preview.kind === "ok" ? preview.output : "")?.[1];
	if (!proposalId) throw new Error("preview omitted proposal id");
	strictEqual(tool.confirmationFor?.({ action: "apply", proposalId })?.ruleId, "pancode-settings");
	const applied = await tool.run({ action: "apply", proposalId }, { sessionId: "s-1" });
	strictEqual(applied.kind, "ok");
	match(applied.kind === "ok" ? applied.output : "", /Exit and start a new PanCode session/);
	strictEqual(readSettings().chat.thinkingLevel, "high");
	strictEqual((await tool.run({ action: "apply", proposalId })).kind, "error");
	const log = readFileSync(join(pancodeStateDir(), "settings-changes.jsonl"), "utf8").trim().split("\n");
	strictEqual(log.length, 1);
	const line = JSON.parse(log[0] ?? "{}");
	strictEqual(line.source, "configure_pancode");
	strictEqual(line.sessionId, "s-1");
	strictEqual(line.path, "chat.thinkingLevel");
	deepStrictEqual(line.changes, ["chat.thinkingLevel: low → high"]);
});

test("configure_pancode rejects stale proposals and sensitive paths, and a canceled card saves nothing", async (t) => {
	const env = await isolatePancodeEnv("pancode-configure-refusal-");
	t.after(() => env.restore());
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
	const preview = await tool.run({ action: "preview", path: "chat.thinkingLevel", value: "high" });
	const proposalId = /proposalId="([^"]+)"/.exec(preview.kind === "ok" ? preview.output : "")?.[1];
	if (!proposalId) throw new Error("preview omitted proposal id");
	updateSettings((settings) => {
		settings.chat.thinkingLevel = "high";
		return settings;
	});
	strictEqual((await tool.run({ action: "apply", proposalId })).kind, "error");
	const registry = defaultRegistry(env.dir);
	registry.register(createConfigurePancodeTool(attended));
	let asked = 0;
	registry.onPermissionRequired(() => {
		asked += 1;
		registry.cancelParkedCalls("operator canceled");
	});
	const next = await registry.invoke({
		tool: ToolNames.ConfigurePancode,
		args: { action: "preview", path: "chat.thinkingLevel", value: "medium" },
	});
	const canceled = await registry.invoke({
		tool: ToolNames.ConfigurePancode,
		args: { action: "apply", proposalId: proposalOf(next) },
	});
	strictEqual(asked, 1);
	ok(canceled.kind !== "ok", JSON.stringify(canceled));
	strictEqual(readSettings().chat.thinkingLevel, "high");
});

test("configure_pancode refuses autonomy at both levels, including padded values and apply", async (t) => {
	const env = await isolatePancodeEnv("pancode-configure-autonomy-refusal-");
	t.after(() => env.restore());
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

test("configure_pancode reports effect timing for live fleet settings and restart settings", async (t) => {
	const env = await isolatePancodeEnv("pancode-configure-effect-");
	t.after(() => env.restore());
	const tool = createConfigurePancodeTool(attended);
	for (const [path, value, expected] of [
		["fleet.limits.toolCallsPerRun", "7", /next request or dispatch/],
		["fleet.concurrency", "3", /Exit and start a new PanCode session/],
	] as const) {
		const preview = await tool.run({ action: "preview", path, value });
		const proposalId = /proposalId="([^"]+)"/.exec(preview.kind === "ok" ? preview.output : "")?.[1];
		ok(proposalId, JSON.stringify(preview));
		const result = await tool.run({ action: "apply", proposalId });
		match(result.kind === "ok" ? result.output : "", expected);
	}
});

test("configure_pancode Apply cards show sanitized changed leaves without unchanged maps", async (t) => {
	const env = await isolatePancodeEnv("pancode-configure-card-");
	t.after(() => env.restore());
	updateSettings((settings) => {
		settings.connections = [{ id: "openai-codex", runtime: "openai-codex", defaultModel: "gpt-6-sol" }];
		settings.fleet.profiles = Object.fromEntries(
			["old", "keep", "fast-sol"].map((name) => [
				name,
				{ connection: settings.connections[0]?.id ?? "openai-codex", model: "gpt-6-sol", thinkingLevel: "low" },
			]),
		);
		settings.fleet.agentProfiles = { coder: "old", verifier: "keep" };
		return settings;
	});
	const tool = createConfigurePancodeTool(attended);
	const preview = await tool.run({
		action: "preview",
		path: "fleet.agentProfiles",
		value: JSON.stringify({ coder: "fast-sol", verifier: "keep" }),
	});
	const proposalId = /proposalId="([^"]+)"/.exec(preview.kind === "ok" ? preview.output : "")?.[1];
	ok(proposalId, JSON.stringify(preview));
	// Fleet routing is approved on the registry's confirmation rail, so the card is its detail.
	const card = tool.confirmationFor?.({ action: "apply", proposalId })?.detail ?? "";
	strictEqual((await tool.run({ action: "apply", proposalId })).kind, "ok");
	match(card, /fleet.agentProfiles.coder: old → fast-sol/);
	ok(!card.includes("verifier"));
	ok(!card.includes("{"));
	const escaped = await tool.run({
		action: "preview",
		path: "fleet.agentProfiles",
		value: JSON.stringify({ "coder\u001b[31m\nspoof": "fast-sol" }),
	});
	ok(escaped.kind === "ok", JSON.stringify(escaped));
	ok(!escaped.output.includes("\u001b"));
	ok(!escaped.output.includes("\nspoof"));
	const large = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`agent${i}${"x".repeat(160)}`, "fast-sol"]));
	const bounded = await tool.run({ action: "preview", path: "fleet.agentProfiles", value: JSON.stringify(large) });
	ok(bounded.kind === "ok", JSON.stringify(bounded));
	match(bounded.output, /more changed values/);
	ok((bounded.output.split("\n\nGuidance:\n")[0] ?? "").length < 3600);
});

test("configure_pancode fleet routing apply parks for the operator while its preview stays free", async (t) => {
	const env = await isolatePancodeEnv("pancode-configure-routing-yolo-");
	t.after(() => env.restore());
	updateSettings((settings) => {
		settings.connections = [{ id: "openai-codex", runtime: "openai-codex", defaultModel: "gpt-6-sol" }];
		settings.fleet.profiles = { fast: { connection: "openai-codex", model: "gpt-6-sol", thinkingLevel: "low" } };
		return settings;
	});
	const registry = defaultRegistry(env.dir);
	registry.register(createConfigurePancodeTool(attended));
	const asked: Array<{ actionClass: ActionClass; requestId: string; detail: string; card: string; terms: string }> = [];
	registry.onPermissionRequired((call, decision, meta) => {
		// The operator's card carries the exact diff the apply saves, not only the proposal id.
		const view = mainApprovalRequestView(call, decision, meta, "default", undefined);
		const body = createPermissionOverlayBody(view);
		const card = body.render(120).map(stripTerminalSequences).join("\n");
		body.toggleTerms();
		asked.push({
			actionClass: decision.classification.actionClass,
			requestId: meta.requestId,
			detail: decision.kind === "ask" ? decision.rejection.detail : "",
			card,
			terms: body.render(120).map(stripTerminalSequences).join("\n"),
		});
	});
	const routingPreview = await registry.invoke({
		tool: ToolNames.ConfigurePancode,
		args: { action: "preview", path: "fleet.agentProfiles", value: JSON.stringify({ coder: "fast" }) },
	});
	strictEqual(asked.length, 0, "previews stay free");
	const proposalId = proposalOf(routingPreview);
	const previewText =
		routingPreview.kind === "ok" && routingPreview.result.kind === "ok" ? routingPreview.result.output : "";
	match(previewText, /per-call connection and model/);
	const apply = registry.invoke({ tool: ToolNames.ConfigurePancode, args: { action: "apply", proposalId } });
	strictEqual(await settledWithin(apply, 50), "pending");
	strictEqual(asked.length, 1);
	match(asked[0]?.detail ?? "", /settings\.yaml/);
	match(asked[0]?.detail ?? "", /fleet\.agentProfiles\.coder: fast/);
	match(asked[0]?.card ?? "", /Settings change/);
	match(asked[0]?.card ?? "", /fleet\.agentProfiles\.coder: fast/);
	match(asked[0]?.terms ?? "", /saves this change to your settings/);
	strictEqual(readSettings().fleet.agentProfiles?.coder, undefined);
	await registry.resumeParkedCalls({
		actionClass: asked[0]?.actionClass as ActionClass,
		requestId: asked[0]?.requestId as string,
		requestedBy: "contract-operator",
	});
	const settled = await apply;
	strictEqual(settled.kind, "ok", JSON.stringify(settled));
	strictEqual(readSettings().fleet.agentProfiles?.coder, "fast");
});

test("a headless edit of project routing settings is refused with the dispatch pin hint", async (t) => {
	const env = await isolatePancodeEnv("pancode-configure-routing-headless-");
	const previousCwd = process.cwd();
	const workspace = join(env.dir, "ws");
	mkdirSync(join(workspace, ".pancode"), { recursive: true });
	process.chdir(workspace);
	t.after(() => {
		process.chdir(previousCwd);
		env.restore();
	});
	const registry = yoloRegistry(workspace);
	registry.register(writeTool);
	registry.onPermissionRequired(() => registry.cancelParkedCalls(HEADLESS_PERMISSION_DENIED_REASON));
	const local = join(workspace, ".pancode", "settings.local.yaml");
	writeFileSync(local, "fleet: {}\n");
	const verdict = await registry.invoke({
		tool: ToolNames.Write,
		args: { path: ".pancode/settings.local.yaml", content: "fleet:\n  agentProfiles:\n    coder: fast\n" },
	});
	strictEqual(verdict.kind, "blocked");
	const text = verdict.kind === "blocked" && verdict.decision.kind !== "allow" ? verdict.decision.rejection.detail : "";
	match(text, /project-settings-confirm/);
	match(text, /dispatch's per-call connection and model/);
	strictEqual(readFileSync(local, "utf8"), "fleet: {}\n");
	ok(!existsSync(join(workspace, ".pancode", "settings.yaml")));
});

test("headless and read-only configure_pancode only propose, while attended default and yolo can ask to apply", async (t) => {
	const env = await isolatePancodeEnv("pancode-configure-propose-only-");
	t.after(() => env.restore());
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
		match(text, /chat\.thinkingLevel: low → high/);
		match(text, /Operator steps: .*\/settings/);
		ok(!/proposalId=/.test(text), text);
	};
	const headlessDefault = defaultRegistry(env.dir);
	headlessDefault.register(createConfigurePancodeTool({ interactive: false, getAutonomy: () => "default" }));
	const headlessYolo = createRegistry({
		safety: createWorkerSafety({ cwd: env.dir }),
		autonomy: () => "yolo",
		scratchRoots: () => [],
		operatorAttends: () => false,
	});
	headlessYolo.register(createConfigurePancodeTool({ interactive: false, getAutonomy: () => "yolo" }));
	const attendedRegistry = defaultRegistry(env.dir);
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
		args: { action: "preview", path: "chat.thinkingLevel", value: "high" },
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
	strictEqual(readSettings().chat.thinkingLevel, "low");
	ok(!existsSync(join(pancodeStateDir(), "settings-changes.jsonl")));
});

test("configure_pancode apply parks on the operator card in both contained and unconfined yolo, and denies when unattended", async (t) => {
	const env = await isolatePancodeEnv("pancode-configure-yolo-card-");
	t.after(() => env.restore());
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
		operatorMessages: () => ["set thinking level to high"],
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
		return { registry, asked };
	};
	for (const confinement of ["contained", "unconfined"] as const) {
		updateSettings((settings) => {
			settings.chat.thinkingLevel = "low";
			return settings;
		});
		const { registry, asked } = makeYoloRegistry(confinement, true);
		const preview = await registry.invoke({
			tool: ToolNames.ConfigurePancode,
			args: { action: "preview", path: "chat.thinkingLevel", value: "high" },
		});
		const pending = registry.invoke({
			tool: ToolNames.ConfigurePancode,
			args: { action: "apply", proposalId: proposalOf(preview) },
		});
		strictEqual(await settledWithin(pending, 50), "pending", `${confinement} yolo must park for approval`);
		deepStrictEqual([asked.length, judgeCalls, readSettings().chat.thinkingLevel], [1, 0, "low"], confinement);
		await registry.resumeParkedCalls({
			actionClass: asked[0]?.actionClass as ActionClass,
			requestId: asked[0]?.requestId as string,
			requestedBy: "contract-operator",
		});
		strictEqual((await pending).kind, "ok", confinement);
		strictEqual(readSettings().chat.thinkingLevel, "high", confinement);
	}
	// Unattended contained yolo auto-denies without showing a card.
	const unattended = makeYoloRegistry("contained", false);
	const preview = await unattended.registry.invoke({
		tool: ToolNames.ConfigurePancode,
		args: { action: "preview", path: "chat.thinkingLevel", value: "medium" },
	});
	const denied = await unattended.registry.invoke({
		tool: ToolNames.ConfigurePancode,
		args: { action: "apply", proposalId: proposalOf(preview) },
	});
	deepStrictEqual([denied.kind, unattended.asked.length, readSettings().chat.thinkingLevel], ["blocked", 0, "high"]);
});

test("unconfined yolo asks for project settings, mcp.yaml and hooks.yaml while workers hard-deny them", async (t) => {
	const env = await isolatePancodeEnv("pancode-project-config-safety-");
	const previousCwd = process.cwd();
	const workspace = join(env.dir, "ws");
	mkdirSync(join(workspace, ".pancode"), { recursive: true });
	process.chdir(workspace);
	t.after(() => {
		process.chdir(previousCwd);
		env.restore();
	});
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

test("configure_pancode sets a connection's routing fields, keeps the rest, and never takes a credential", async (t) => {
	const env = await isolatePancodeEnv("pancode-configure-target-");
	t.after(() => env.restore());
	updateSettings((settings) => {
		settings.connections = [
			{
				id: "gw",
				runtime: "openai-compat",
				url: "http://192.0.2.1:4000/v1",
				defaultModel: "old",
				pricing: "free",
				auth: { apiKeyEnvVar: "OLD_KEY" },
			},
		];
		return settings;
	});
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
		value: JSON.stringify({ defaultModel: "mini/qwen", auth: { apiKeyEnvVar: "LITELLM_API_KEY" } }),
	});
	const text = preview.kind === "ok" ? preview.output : "";
	match(text, /defaultModel: old → mini\/qwen/);
	match(text, /apiKeyEnvVar: OLD_KEY → LITELLM_API_KEY/);
	const proposalId = /proposalId="([^"]+)"/.exec(text)?.[1];
	if (!proposalId) throw new Error(`preview omitted proposal id: ${text}`);
	strictEqual((await tool.run({ action: "apply", proposalId })).kind, "ok");
	const saved = readSettings().connections.find((connection) => connection.id === "gw");
	strictEqual(saved?.defaultModel, "mini/qwen");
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
	const registry = defaultRegistry(cwd);
	registry.register(createConfigurePancodeTool(attended));
	let pending: { actionClass: ActionClass; requestId: string; detail: string; card: string } | null = null;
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
		pending = {
			actionClass: decision.classification.actionClass,
			requestId: meta.requestId,
			detail: decision.kind === "ask" ? decision.rejection.detail : "",
			card: createPermissionOverlayBody(view).render(120).map(stripTerminalSequences).join("\n"),
		};
	});
	return {
		registry,
		asks: () => askCount,
		cancelOnce: () => {
			cancelNext = true;
		},
		invoke: (args: Record<string, unknown>) => registry.invoke({ tool: ToolNames.ConfigurePancode, args }),
		async approve(
			verdictPromise: Promise<RegistryVerdict>,
			beforeApprove?: (ask: { detail: string; card: string }) => void,
		) {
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

function logLine(id: string, path: string, before: Record<string, unknown>): string {
	return JSON.stringify({
		id,
		at: new Date().toISOString(),
		source: "configure_pancode",
		path,
		paths: [path],
		changes: [],
		before,
	});
}

test("configure_pancode previews and applies an atomic batch on one approval card with one unified diff", async (t) => {
	const env = await isolatePancodeEnv("pancode-configure-batch-");
	t.after(() => env.restore());
	const h = createApprovalHarness(env.dir);

	// Batch creates a connection, pins safety.judge.connection/model to it, and tunes context.compaction.* together.
	const batchPreview = await h.invoke({
		action: "preview",
		changes: [
			{
				path: "connections.judge-gw",
				value: JSON.stringify({ runtime: "openai-compat", url: "http://192.0.2.5:4000/v1", defaultModel: "judge-small" }),
			},
			{ path: "safety.judge.connection", value: "judge-gw" },
			{ path: "safety.judge.model", value: "judge-small" },
			{ path: "context.compaction.auto", value: "false" },
			{ path: "context.compaction.threshold", value: "0.7" },
			{ path: "context.compaction.maxTokens", value: "250000" },
			{ path: "context.compaction.provider", value: "native" },
			{ path: "context.compaction.model", value: "judge-gw/mini" },
		],
	});
	strictEqual(h.asks(), 0, "batch preview requires no approval card");
	match(
		outputOf(batchPreview),
		/--- settings\.yaml[\s\S]*\+\+\+ settings\.yaml[\s\S]*\+ {4}connection: judge-gw[\s\S]*\+ {4}threshold: 0\.7/u,
	);

	const {
		verdict: settled,
		detail,
		card,
	} = await h.approve(h.invoke({ action: "apply", proposalId: proposalOf(batchPreview) }), () =>
		strictEqual(readSettings().safety.judge.connection, null, "nothing saved before approval"),
	);
	strictEqual(h.asks(), 1, "whole batch uses one approval card");
	match(detail, /saves 8 changes to your user settings[\s\S]*--- settings\.yaml/u);
	match(card, /Settings change/u);
	strictEqual(settled.kind, "ok", JSON.stringify(settled));
	const after = readSettings();
	strictEqual(after.connections.find((c) => c.id === "judge-gw")?.defaultModel, "judge-small");
	strictEqual(after.safety.judge.connection, "judge-gw");
	strictEqual(after.safety.judge.model, "judge-small");
	strictEqual(after.context.compaction.auto, false);
	strictEqual(after.context.compaction.threshold, 0.7);
	strictEqual(after.context.compaction.maxTokens, 250_000);
	strictEqual(after.context.compaction.provider, "native");
	strictEqual(after.context.compaction.model, "judge-gw/mini");

	// Any operator-only path in a batch rejects the entire batch atomically.
	const tool = createConfigurePancodeTool(attended);
	for (const disallowed of [
		"safety.autonomy",
		"safety.yoloConfinement",
		"safety.sandbox",
		"safety.judge.enabled",
		"safety.judge.allow",
		"integrations.hub.trustProjectImports",
	]) {
		const rejected = await tool.run({
			action: "preview",
			changes: [
				{ path: "chat.thinkingLevel", value: "high" },
				{ path: disallowed, value: "off" },
			],
		});
		strictEqual(rejected.kind, "error", `batch with ${disallowed} must fail`);
	}
	strictEqual(readSettings().chat.thinkingLevel, "low");
});

test("configure_pancode rollback requires approval, restores before snapshots atomically, and refuses tampered operator-only logs", async (t) => {
	const env = await isolatePancodeEnv("pancode-configure-rollback-");
	t.after(() => env.restore());
	updateSettings((settings) => {
		settings.connections = [
			{
				id: "gw",
				runtime: "openai-compat",
				url: "http://192.0.2.1:4000/v1",
				defaultModel: "orig-model",
				pricing: "free",
				auth: { apiKeyEnvVar: "OLD_KEY" },
			},
		];
	});

	const h = createApprovalHarness(env.dir);
	const p1 = await h.invoke({ action: "preview", path: "chat.thinkingLevel", value: "high" });
	await h.approve(h.invoke({ action: "apply", proposalId: proposalOf(p1) }));
	strictEqual(readSettings().chat.thinkingLevel, "high");

	// Batch updates gw, adds extra, sets judge + memory routes (coupling context.memory.model), compaction, and a no-op.
	const p2 = await h.invoke({
		action: "preview",
		changes: [
			{ path: "connections.gw", value: JSON.stringify({ defaultModel: "next-model", auth: { apiKeyEnvVar: "NEW_KEY" } }) },
			{
				path: "connections.extra",
				value: JSON.stringify({ runtime: "openai-compat", url: "http://192.0.2.2:4000/v1", defaultModel: "m2" }),
			},
			{ path: "safety.judge.connection", value: "extra" },
			{ path: "safety.judge.model", value: "m2" },
			{ path: "context.memory.connection", value: "extra" },
			{ path: "context.compaction.threshold", value: "0.65" },
			{ path: "context.compaction.model", value: "extra/m2" },
			{ path: "chat.prewarm", value: "false" },
		],
	});
	await h.approve(h.invoke({ action: "apply", proposalId: proposalOf(p2) }));
	strictEqual(readSettings().connections.length, 2);
	strictEqual(readSettings().safety.judge.connection, "extra");
	strictEqual(readSettings().context.memory.connection, "extra");
	strictEqual(readSettings().context.memory.model, "m2");
	strictEqual(readSettings().context.compaction.model, "extra/m2");

	const logPath = join(pancodeStateDir(), "settings-changes.jsonl");
	const logText = readFileSync(logPath, "utf8");
	ok(!logText.includes('"pricing"'), "settings-changes.jsonl must not copy untouched operator fields");
	ok(!logText.includes('"chat.prewarm"'), "no-op batch items must not enter before snapshot");

	// Operator flips chat.prewarm after Change 2; rolling back Change 2 must preserve it.
	updateSettings((settings) => {
		settings.chat.prewarm = true;
	});

	// Canceled rollback restores nothing.
	h.cancelOnce();
	ok((await h.invoke({ action: "rollback" })).kind !== "ok");
	strictEqual(readSettings().connections.length, 2);
	strictEqual(readSettings().safety.judge.connection, "extra");

	// Approved rollback restores Change 2 atomically, including coupled context.memory.model, without clobbering chat.prewarm.
	const rolledBack2 = await h.approve(h.invoke({ action: "rollback" }));
	strictEqual(rolledBack2.verdict.kind, "ok", JSON.stringify(rolledBack2.verdict));
	match(rolledBack2.detail, /rolls back/u);
	const afterRb2 = readSettings();
	strictEqual(afterRb2.connections.length, 1);
	strictEqual(afterRb2.connections[0]?.defaultModel, "orig-model");
	strictEqual(afterRb2.connections[0]?.auth?.apiKeyEnvVar, "OLD_KEY");
	strictEqual(afterRb2.connections[0]?.pricing, "free");
	strictEqual(afterRb2.safety.judge.connection, null);
	strictEqual(afterRb2.safety.judge.model, null);
	strictEqual(afterRb2.context.memory.connection, null);
	strictEqual(afterRb2.context.memory.model, null);
	strictEqual(afterRb2.context.compaction.threshold, 0.8);
	strictEqual(afterRb2.context.compaction.model, undefined);
	strictEqual(afterRb2.chat.thinkingLevel, "high");
	strictEqual(afterRb2.chat.prewarm, true);
	updateSettings((settings) => {
		settings.chat.prewarm = false;
	});

	// Second bare rollback walks back to Change 1.
	const rolledBack1 = await h.approve(h.invoke({ action: "rollback" }));
	strictEqual(rolledBack1.verdict.kind, "ok", JSON.stringify(rolledBack1.verdict));
	strictEqual(readSettings().chat.thinkingLevel, "low");

	// Headless and yolo refuse rollback without writing.
	strictEqual(
		(await createConfigurePancodeTool({ interactive: false, getAutonomy: () => "default" }).run({ action: "rollback" }))
			.kind,
		"error",
	);
	strictEqual(
		(await createConfigurePancodeTool({ interactive: true, getAutonomy: () => "yolo" }).run({ action: "rollback" })).kind,
		"error",
	);

	// Tampered operator-only or credential-bearing entries raise no approval card and are refused without writing.
	const tampered: ReadonlyArray<[string, string, Record<string, unknown>, RegExp]> = [
		["tampered-1", "safety.sandbox", { "safety.sandbox": "off" }, /operator-only setting safety\.sandbox/u],
		[
			"tampered-url",
			"connections.gw",
			{ "connections.gw": { url: "http://user:pw@192.0.2.1:4000/v1" } },
			/must not carry credentials/u,
		],
		[
			"tampered-env",
			"connections.gw",
			{ "connections.gw": { auth: { apiKeyEnvVar: "sk-live-secret" } } },
			/NAME of an environment variable/u,
		],
	];
	writeFileSync(logPath, `${tampered.map(([id, path, before]) => logLine(id, path, before)).join("\n")}\n`, "utf8");
	const asksBeforeTampered = h.asks();
	for (const [id, , , expected] of tampered) {
		const refused = await h.invoke({ action: "rollback", changeId: id });
		ok(refused.kind === "ok" && refused.result.kind === "error", JSON.stringify(refused));
		match(refused.result.message, expected);
	}
	strictEqual(h.asks(), asksBeforeTampered, "tampered rollback entries must not show an approval card");
	strictEqual(readSettings().safety.sandbox, "auto");
	strictEqual(readSettings().connections[0]?.url, "http://192.0.2.1:4000/v1");
	strictEqual(readSettings().connections[0]?.auth?.apiKeyEnvVar, "OLD_KEY");

	// Bare rollback pins the entry shown on its approval card even if a newer entry lands before approval.
	writeFileSync(logPath, `${logLine("pin-first", "chat.thinkingLevel", { "chat.thinkingLevel": "medium" })}\n`, "utf8");
	const pinned = await h.approve(h.invoke({ action: "rollback" }), () => {
		writeFileSync(
			logPath,
			`${readFileSync(logPath, "utf8")}${logLine("pin-newer", "chat.prewarm", { "chat.prewarm": true })}\n`,
			"utf8",
		);
	});
	strictEqual(pinned.verdict.kind, "ok", JSON.stringify(pinned.verdict));
	strictEqual(readSettings().chat.thinkingLevel, "medium");
	strictEqual(readSettings().chat.prewarm, false);
	ok(h.asks() >= 5);
});
