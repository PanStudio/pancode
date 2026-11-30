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
import { stripTerminalSequences } from "../../src/engine/tui.js";
import { createWorkerSafety } from "../../src/engine/worker-tools.js";
import { createPermissionOverlayBody } from "../../src/interactive/permission-overlay.js";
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
	const asked: Array<{ actionClass: ActionClass; requestId: string; detail: string; card: string }> = [];
	registry.onPermissionRequired((call, decision, meta) => {
		// The operator's card carries the exact diff the apply saves, not only the proposal id.
		const view = mainApprovalRequestView(call, decision, meta, "default", undefined);
		asked.push({
			actionClass: decision.classification.actionClass,
			requestId: meta.requestId,
			detail: decision.kind === "ask" ? decision.rejection.detail : "",
			card: createPermissionOverlayBody(view).render(120).map(stripTerminalSequences).join("\n"),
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
	match(asked[0]?.card ?? "", /saves this change to your settings/);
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

test("at yolo, headless and read-only configure_pancode only proposes: the diff and the operator's steps", async (t) => {
	const env = await isolatePancodeEnv("pancode-configure-propose-only-");
	t.after(() => env.restore());
	strictEqual(configurePancodeApplyRefusal({ autonomy: "default", interactive: true, readOnly: false }), null);
	match(configurePancodeApplyRefusal({ autonomy: "yolo", interactive: true, readOnly: false }) ?? "", /yolo/);
	match(configurePancodeApplyRefusal({ autonomy: "default", interactive: false, readOnly: false }) ?? "", /headless/);
	match(configurePancodeApplyRefusal({ autonomy: "default", interactive: true, readOnly: true }) ?? "", /read-only/);
	const proposeOnly = async (verdict: Promise<RegistryVerdict>) => {
		const text = outputOf(await verdict);
		match(text, /not applied/);
		match(text, /chat\.thinkingLevel: low → high/);
		match(text, /Operator steps: .*\/settings/);
		ok(!/proposalId=/.test(text), text);
	};
	const yolo = yoloRegistry(env.dir);
	yolo.register(createConfigurePancodeTool({ interactive: true, getAutonomy: () => "yolo" }));
	const headless = defaultRegistry(env.dir);
	headless.register(createConfigurePancodeTool({ interactive: false, getAutonomy: () => "default" }));
	const attendedRegistry = defaultRegistry(env.dir);
	attendedRegistry.register(createConfigurePancodeTool(attended));
	let asked = 0;
	for (const registry of [yolo, headless, attendedRegistry]) {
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
	await proposeOnly(yolo.invoke(preview));
	await proposeOnly(headless.invoke(preview));
	const readOnly = { turnConstraints: { readOnly: true as const } };
	await proposeOnly(attendedRegistry.invoke(preview, readOnly));
	for (const [registry, options] of [
		[yolo, undefined],
		[headless, undefined],
		[attendedRegistry, readOnly],
	] as const) {
		const verdict = await registry.invoke(apply, options);
		ok(verdict.kind !== "ok" || verdict.result.kind !== "ok", JSON.stringify(verdict));
	}
	strictEqual(asked, 0);
	strictEqual(readSettings().chat.thinkingLevel, "low");
	ok(!existsSync(join(pancodeStateDir(), "settings-changes.jsonl")));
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

test("configure_pancode previews and applies an atomic batch on one approval card with one unified diff", async (t) => {
	const env = await isolatePancodeEnv("pancode-configure-batch-");
	t.after(() => env.restore());
	const registry = defaultRegistry(env.dir);
	registry.register(createConfigurePancodeTool(attended));
	const asked: Array<{ actionClass: ActionClass; requestId: string; detail: string; card: string }> = [];
	registry.onPermissionRequired((call, decision, meta) => {
		const view = mainApprovalRequestView(call, decision, meta, "default", undefined);
		asked.push({
			actionClass: decision.classification.actionClass,
			requestId: meta.requestId,
			detail: decision.kind === "ask" ? decision.rejection.detail : "",
			card: createPermissionOverlayBody(view).render(120).map(stripTerminalSequences).join("\n"),
		});
	});

	// Batch creates a connection, pins safety.judge.connection/model to it, and tunes context.compaction.* together.
	const batchPreview = await registry.invoke({
		tool: ToolNames.ConfigurePancode,
		args: {
			action: "preview",
			changes: [
				{
					path: "connections.judge-gw",
					value: JSON.stringify({
						runtime: "openai-compat",
						url: "http://192.0.2.5:4000/v1",
						defaultModel: "judge-small",
					}),
				},
				{ path: "safety.judge.connection", value: "judge-gw" },
				{ path: "safety.judge.model", value: "judge-small" },
				{ path: "context.compaction.auto", value: "false" },
				{ path: "context.compaction.threshold", value: "0.7" },
				{ path: "context.compaction.maxTokens", value: "250000" },
				{ path: "context.compaction.provider", value: "native" },
				{ path: "context.compaction.model", value: "judge-gw/mini" },
			],
		},
	});
	strictEqual(asked.length, 0, "batch preview requires no approval card");
	const previewOut = outputOf(batchPreview);
	match(previewOut, /--- settings\.yaml/u);
	match(previewOut, /\+\+\+ settings\.yaml/u);
	match(previewOut, /\+ {4}connection: judge-gw/u);
	match(previewOut, /\+ {4}threshold: 0\.7/u);
	const proposalId = proposalOf(batchPreview);

	const applyPromise = registry.invoke({
		tool: ToolNames.ConfigurePancode,
		args: { action: "apply", proposalId },
	});
	strictEqual(await settledWithin(applyPromise, 50), "pending");
	strictEqual(asked.length, 1, "whole batch uses one approval card");
	match(asked[0]?.detail ?? "", /saves 8 changes to your user settings/u);
	match(asked[0]?.detail ?? "", /--- settings\.yaml/u);
	match(asked[0]?.card ?? "", /Settings change/u);
	strictEqual(readSettings().safety.judge.connection, null, "nothing saved before approval");

	await registry.resumeParkedCalls({
		actionClass: asked[0]?.actionClass as ActionClass,
		requestId: asked[0]?.requestId as string,
		requestedBy: "contract-operator",
	});
	const settled = await applyPromise;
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
		return settings;
	});

	const registry = defaultRegistry(env.dir);
	registry.register(createConfigurePancodeTool(attended));
	let pendingAsk: { actionClass: ActionClass; requestId: string; detail: string } | null = null;
	let cancelNext = false;
	let askCount = 0;
	registry.onPermissionRequired((_call, decision, meta) => {
		askCount += 1;
		if (cancelNext) {
			cancelNext = false;
			registry.cancelParkedCalls("operator canceled rollback");
			return;
		}
		pendingAsk = {
			actionClass: decision.classification.actionClass,
			requestId: meta.requestId,
			detail: decision.kind === "ask" ? decision.rejection.detail : "",
		};
	});
	const approveLatest = async (verdictPromise: Promise<RegistryVerdict>, beforeApprove?: () => void) => {
		strictEqual(await settledWithin(verdictPromise, 50), "pending");
		ok(pendingAsk);
		beforeApprove?.();
		const ask = pendingAsk;
		pendingAsk = null;
		await registry.resumeParkedCalls({
			actionClass: ask.actionClass,
			requestId: ask.requestId,
			requestedBy: "contract-operator",
		});
		return { verdict: await verdictPromise, detail: ask.detail };
	};

	// Change 1: single setting.
	const p1 = await registry.invoke({
		tool: ToolNames.ConfigurePancode,
		args: { action: "preview", path: "chat.thinkingLevel", value: "high" },
	});
	await approveLatest(
		registry.invoke({ tool: ToolNames.ConfigurePancode, args: { action: "apply", proposalId: proposalOf(p1) } }),
	);
	strictEqual(readSettings().chat.thinkingLevel, "high");

	// Change 2: batch updating existing connection, adding a new connection, judge route, memory connection
	// (which couples context.memory.model), compaction fields, and a no-op setting (chat.prewarm=false).
	const p2 = await registry.invoke({
		tool: ToolNames.ConfigurePancode,
		args: {
			action: "preview",
			changes: [
				{
					path: "connections.gw",
					value: JSON.stringify({ defaultModel: "next-model", auth: { apiKeyEnvVar: "NEW_KEY" } }),
				},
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
		},
	});
	await approveLatest(
		registry.invoke({ tool: ToolNames.ConfigurePancode, args: { action: "apply", proposalId: proposalOf(p2) } }),
	);
	strictEqual(readSettings().connections.length, 2);
	strictEqual(readSettings().safety.judge.connection, "extra");
	strictEqual(readSettings().context.memory.connection, "extra");
	strictEqual(readSettings().context.memory.model, "m2");
	strictEqual(readSettings().context.compaction.model, "extra/m2");

	// Verify logged before snapshot omits untouched operator fields and no-op batch items.
	const logText = readFileSync(join(pancodeStateDir(), "settings-changes.jsonl"), "utf8");
	ok(!logText.includes('"pricing"'), "settings-changes.jsonl must not copy untouched operator fields");
	ok(!logText.includes('"chat.prewarm"'), "no-op batch items must not enter before snapshot");

	// Operator flips chat.prewarm after Change 2; rolling back Change 2 must preserve it.
	updateSettings((settings) => {
		settings.chat.prewarm = true;
		return settings;
	});

	// Canceled rollback restores nothing.
	cancelNext = true;
	const canceled = await registry.invoke({ tool: ToolNames.ConfigurePancode, args: { action: "rollback" } });
	ok(canceled.kind !== "ok");
	strictEqual(readSettings().connections.length, 2);
	strictEqual(readSettings().safety.judge.connection, "extra");

	// Approved rollback restores Change 2 atomically, including coupled context.memory.model, without clobbering chat.prewarm.
	const rolledBack2 = await approveLatest(
		registry.invoke({ tool: ToolNames.ConfigurePancode, args: { action: "rollback" } }),
	);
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
		return settings;
	});

	// Second bare rollback walks back to Change 1.
	const rolledBack1 = await approveLatest(
		registry.invoke({ tool: ToolNames.ConfigurePancode, args: { action: "rollback" } }),
	);
	strictEqual(rolledBack1.verdict.kind, "ok", JSON.stringify(rolledBack1.verdict));
	strictEqual(readSettings().chat.thinkingLevel, "low");

	// Headless and yolo refuse rollback without writing.
	const headlessTool = createConfigurePancodeTool({ interactive: false, getAutonomy: () => "default" });
	strictEqual((await headlessTool.run({ action: "rollback" })).kind, "error");
	const yoloTool = createConfigurePancodeTool({ interactive: true, getAutonomy: () => "yolo" });
	strictEqual((await yoloTool.run({ action: "rollback" })).kind, "error");

	// A tampered settings-changes.jsonl entry naming an operator-only setting or credential-bearing connection
	// raises no approval card and is refused without writing.
	const logPath = join(pancodeStateDir(), "settings-changes.jsonl");
	const tamperedEntries = [
		{
			id: "tampered-1",
			path: "safety.sandbox",
			paths: ["safety.sandbox"],
			before: { "safety.sandbox": "off" },
			expected: /operator-only setting safety\.sandbox/u,
		},
		{
			id: "tampered-url",
			path: "connections.gw",
			paths: ["connections.gw"],
			before: { "connections.gw": { url: "http://user:pw@192.0.2.1:4000/v1" } },
			expected: /must not carry credentials/u,
		},
		{
			id: "tampered-env",
			path: "connections.gw",
			paths: ["connections.gw"],
			before: { "connections.gw": { auth: { apiKeyEnvVar: "sk-live-secret" } } },
			expected: /NAME of an environment variable/u,
		},
	];
	writeFileSync(
		logPath,
		`${tamperedEntries
			.map((entry) =>
				JSON.stringify({
					id: entry.id,
					at: new Date().toISOString(),
					source: "configure_pancode",
					path: entry.path,
					paths: entry.paths,
					changes: [],
					before: entry.before,
				}),
			)
			.join("\n")}\n`,
		"utf8",
	);
	const asksBeforeTampered = askCount;
	for (const entry of tamperedEntries) {
		const refused = await registry.invoke({
			tool: ToolNames.ConfigurePancode,
			args: { action: "rollback", changeId: entry.id },
		});
		ok(refused.kind === "ok" && refused.result.kind === "error", JSON.stringify(refused));
		match(refused.result.message, entry.expected);
	}
	strictEqual(askCount, asksBeforeTampered, "tampered rollback entries must not show an approval card");
	strictEqual(readSettings().safety.sandbox, "auto");
	strictEqual(readSettings().connections[0]?.url, "http://192.0.2.1:4000/v1");
	strictEqual(readSettings().connections[0]?.auth?.apiKeyEnvVar, "OLD_KEY");

	// Bare rollback pins the entry shown on its approval card even if a newer entry lands before approval.
	writeFileSync(
		logPath,
		`${JSON.stringify({
			id: "pin-first",
			at: new Date().toISOString(),
			source: "configure_pancode",
			path: "chat.thinkingLevel",
			paths: ["chat.thinkingLevel"],
			changes: ["chat.thinkingLevel: medium → low"],
			before: { "chat.thinkingLevel": "medium" },
		})}\n`,
		"utf8",
	);
	const pinned = await approveLatest(
		registry.invoke({ tool: ToolNames.ConfigurePancode, args: { action: "rollback" } }),
		() => {
			writeFileSync(
				logPath,
				`${readFileSync(logPath, "utf8")}${JSON.stringify({
					id: "pin-newer",
					at: new Date().toISOString(),
					source: "configure_pancode",
					path: "chat.prewarm",
					paths: ["chat.prewarm"],
					changes: ["chat.prewarm: true → false"],
					before: { "chat.prewarm": true },
				})}\n`,
				"utf8",
			);
		},
	);
	strictEqual(pinned.verdict.kind, "ok", JSON.stringify(pinned.verdict));
	strictEqual(readSettings().chat.thinkingLevel, "medium");
	strictEqual(readSettings().chat.prewarm, false);
	ok(askCount >= 5);
});
