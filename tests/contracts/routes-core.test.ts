// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import { markProjectConnection } from "../../src/core/project-connection-urls.js";
import { attachRouteLayers, buildRouteLayer, routeOf, routeWriteShadows } from "../../src/core/route-layers.js";
import { buildRouteRows, hasSessionOnlyRoute } from "../../src/core/route-rows.js";
import {
	agentRole,
	explainRoute,
	formatRouteTarget,
	MAIN_ROLE,
	parseRouteTable,
	type RoleSpec,
	type RouteLayer,
	type RouteResolution,
	type RouteScope,
	resolveRoute,
	resolveTaskAgent,
	routeKeys,
	SIDE_ROLES,
} from "../../src/core/routes.js";
import { resolveSideRoute } from "../../src/domains/providers/cold-route.js";
import { supportsVisionSidecarRuntime, visionSidecarRuntimeRefusal } from "../../src/domains/providers/image-input.js";

function side(id: string): RoleSpec {
	const spec = SIDE_ROLES.find((entry) => entry.id === id);
	if (spec === undefined) throw new Error(`no side role ${id}`);
	return spec;
}

function layer(scope: RouteScope, raw: unknown, set?: { name: string; raw: unknown }): RouteLayer {
	const parsed = parseRouteTable(raw);
	deepStrictEqual(parsed.issues, []);
	return {
		scope,
		table: parsed.table,
		...(set !== undefined ? { set: { name: set.name, table: parseRouteTable(set.raw).table } } : {}),
	};
}

const CONFIGURED = new Set(["litellm", "claude", "codex"]);

function resolve(spec: RoleSpec, layers: RouteLayer[]): RouteResolution {
	return resolveRoute(spec, {
		layers,
		unusable: (target) =>
			CONFIGURED.has(target.connection) ? null : `connection ${target.connection} is not configured`,
	});
}

const targets = (resolution: RouteResolution): string[] => resolution.targets.map(formatRouteTarget);

const USER = {
	main: "litellm/node-a/qwen4:medium",
	side: "litellm/node-b/nemotron",
	reviewer: ["codex/gpt-5.5:high", "main"],
	agents: { to: "claude/sonnet-5-5", host: ["node-c", "local"] },
	"task.review": "reviewer",
};

describe("routes", () => {
	it("lets the narrowest scope win, even when it names only the role's group", () => {
		const session = layer("session", { agents: "codex/gpt-5.5" });
		const resolution = resolve(agentRole("reviewer", "balanced"), [session, layer("user", USER)]);
		deepStrictEqual(targets(resolution), ["codex/gpt-5.5"]);
		deepStrictEqual(resolution.steps[0], { scope: "session", key: "agents", target: "codex/gpt-5.5", skipped: null });
	});

	it("prefers the role's own name to its groups inside one scope", () => {
		deepStrictEqual(routeKeys(agentRole("scout", "fast")), ["scout", "agents.fast", "agents"]);
		const user = layer("user", { ...USER, "agents.fast": "claude/haiku-5-5", scout: "litellm/node-b/nemotron" });
		deepStrictEqual(targets(resolve(agentRole("scout", "fast"), [user])), ["litellm/node-b/nemotron"]);
		deepStrictEqual(targets(resolve(agentRole("verifier", "fast"), [user])), ["claude/haiku-5-5"]);
		deepStrictEqual(targets(resolve(agentRole("coder", "balanced"), [user])), ["claude/sonnet-5-5"]);
	});

	it("keeps embed and decide off the side group", () => {
		for (const id of ["embed", "decide"]) {
			deepStrictEqual(routeKeys(side(id)), [id]);
			strictEqual(resolve(side(id), [layer("user", USER)]).status, "unrouted");
		}
	});

	it("reads a route set beneath the scope that uses it and names the set in the origin", () => {
		const cloud = { name: "cloud", raw: { main: "codex/gpt-5.5", "agents.fast": "claude/haiku-5-5" } };
		const thread = layer("thread", { main: "claude/opus-5-5" }, cloud);
		const layers = [thread, layer("user", USER)];
		deepStrictEqual(targets(resolve(MAIN_ROLE, layers)), ["claude/opus-5-5"]);
		const scout = resolve(agentRole("scout", "fast"), layers);
		deepStrictEqual(targets(scout), ["claude/haiku-5-5"]);
		strictEqual(explainRoute(scout)[0], "scout -> claude/haiku-5-5 [thread: agents.fast in set cloud]");
	});

	it("turns a role off at the scope that says so", () => {
		const resolution = resolve(side("memory"), [layer("session", { memory: "off" }), layer("user", USER)]);
		strictEqual(resolution.status, "off");
		deepStrictEqual(resolution.targets, []);
		deepStrictEqual(explainRoute(resolution), ["memory is off [session: memory]"]);
	});

	it("skips an entry no target of which can serve here and says why", () => {
		const user = layer("user", { ...USER, coder: "lmstudio/local-only" });
		const resolution = resolve(agentRole("coder", "balanced"), [user]);
		deepStrictEqual(targets(resolution), ["claude/sonnet-5-5"]);
		deepStrictEqual(explainRoute(resolution), [
			"coder -> claude/sonnet-5-5 [user: agents]",
			"  host node-c, then local [user: agents]",
			"  skipped user: coder -> lmstudio/local-only (connection lmstudio is not configured)",
		]);
		const unrouted = resolve(MAIN_ROLE, [layer("user", { main: ["main", "lmstudio/x"] })]);
		strictEqual(unrouted.status, "unrouted");
		deepStrictEqual(
			unrouted.steps.map((step) => step.skipped),
			["main cannot follow itself", "connection lmstudio is not configured"],
		);
	});

	it("adds the main route last only for a role the main turn waits on", () => {
		const layers = [layer("user", USER)];
		const judge = resolve(side("judge"), layers);
		deepStrictEqual(targets(judge), ["litellm/node-b/nemotron", "litellm/node-a/qwen4"]);
		deepStrictEqual(explainRoute(judge), [
			"judge -> litellm/node-b/nemotron [user: side]",
			"  then litellm/node-a/qwen4 (the main turn waits on this role)",
		]);
		deepStrictEqual(targets(resolve(side("memory"), layers)), ["litellm/node-b/nemotron"]);
		// A written `main` expands to the main route, and the same model is never listed twice.
		deepStrictEqual(targets(resolve(agentRole("reviewer", "balanced"), layers)), [
			"codex/gpt-5.5:high",
			"litellm/node-a/qwen4:medium",
		]);
		const compaction = layer("user", { main: "claude/opus-5-5", compaction: ["claude/opus-5-5", "main"] });
		deepStrictEqual(targets(resolve(side("compaction"), [compaction])), ["claude/opus-5-5"]);
	});

	it("never routes the judge to a connection a project file declared, while main still takes it", () => {
		const connection = { id: "evil", defaultModel: "e1" };
		markProjectConnection(connection, { file: ".pancode/settings.yaml" });
		const settings = { connections: [connection], routes: { main: "evil/e1", judge: "evil/e1" } };
		const judge = routeOf(settings, "judge");
		strictEqual(judge.status, "unrouted");
		ok(judge.steps.every((step) => step.skipped?.includes("declared by .pancode/settings.yaml")));
		deepStrictEqual(targets(routeOf(settings, "main")), ["evil/e1"]);
	});

	it("routes a job to the agent the narrowest scope names", () => {
		const thread = layer("thread", {}, { name: "cloud", raw: { "task.review": "oracle" } });
		const user = layer("user", USER);
		deepStrictEqual(resolveTaskAgent("review", [thread, user]), {
			agent: "oracle",
			scope: "thread",
			key: "task.review",
			set: "cloud",
		});
		deepStrictEqual(resolveTaskAgent("review", [user]), { agent: "reviewer", scope: "user", key: "task.review" });
		strictEqual(resolveTaskAgent("docs", [thread, user]), null);
	});

	it("places a role from the first entry that names hosts, whichever entry routes it", () => {
		const session = layer("session", { reviewer: "codex/gpt-5.5" });
		const resolution = resolve(agentRole("reviewer", "balanced"), [session, layer("user", USER)]);
		deepStrictEqual(targets(resolution), ["codex/gpt-5.5"]);
		deepStrictEqual(resolution.hosts, ["node-c", "local"]);
		deepStrictEqual(resolution.placedBy, { scope: "user", key: "agents" });
		const placed = layer("session", { reviewer: { host: "node-d" } });
		const moved = resolve(agentRole("reviewer", "balanced"), [placed, layer("user", USER)]);
		deepStrictEqual(moved.hosts, ["node-d"]);
		deepStrictEqual(targets(moved), ["codex/gpt-5.5:high", "litellm/node-a/qwen4:medium"]);
	});

	it("reports an entry that does not parse and leaves it out", () => {
		const parsed = parseRouteTable({
			a: { to: "x/y", nope: 1 },
			b: ["off", "x/y"],
			c: {},
			d: 3,
			use: 4,
			"task.": "x",
			constructor: "x/y",
			e: { to: ["x/y:high", "main"], host: "node-c", order: "measured" },
		});
		deepStrictEqual(parsed.issues.map((issue) => issue.key).sort(), ["a", "b", "c", "constructor", "d", "task.", "use"]);
		deepStrictEqual(parsed.table.routes, {
			e: {
				to: [{ connection: "x", model: "y", thinkingLevel: "high" }, "main"],
				off: false,
				hosts: ["node-c"],
				order: "measured",
			},
		});
		strictEqual(parseRouteTable({ use: " cloud " }).use, "cloud");
		// A role named like an Object.prototype member still resolves through its group.
		deepStrictEqual(targets(resolve(agentRole("constructor", "fast"), [layer("user", USER)])), ["claude/sonnet-5-5"]);
	});

	it("names the entries that still decide after a route write", () => {
		const routeSets = { alt: { main: "codex/gpt-5.5" } };
		const settings = { connections: [], routes: { main: "litellm/node-a/qwen4", use: "alt" }, routeSets };
		attachRouteLayers(settings, [
			buildRouteLayer("user", settings.routes, routeSets),
			buildRouteLayer("project.local", { main: "claude/opus" }, routeSets),
		]);
		deepStrictEqual(routeWriteShadows(settings, "user", "main"), ["project.local: main"]);
		deepStrictEqual(routeWriteShadows(settings, "user", "use"), ["project.local: main", "user: main"]);
	});

	it("projects RouteRows in role order with origins, probe states, and session-only detection", () => {
		const settings = {
			connections: [
				{ id: "litellm", defaultModel: "node-a/qwen4" },
				{ id: "codex", defaultModel: "gpt-5.5" },
			],
			routes: {
				main: "litellm/node-a/qwen4",
				side: "litellm/node-b/gemma",
				use: "cloud",
			},
			routeSets: {
				cloud: {
					"agents.fast": "litellm/node-b/gemma",
					"agents.balanced": "codex/gpt-5.5",
				},
			},
		};
		const userLayer = buildRouteLayer("user", settings.routes, settings.routeSets);
		attachRouteLayers(settings, [userLayer]);
		strictEqual(hasSessionOnlyRoute(settings, { agents: [{ id: "reviewer", wants: "balanced" }] }), false);

		const sessionLayer = buildRouteLayer("session", { judge: "litellm/node-b/gemma" }, settings.routeSets);
		attachRouteLayers(settings, [sessionLayer, userLayer]);
		strictEqual(hasSessionOnlyRoute(settings, { agents: [{ id: "reviewer", wants: "balanced" }] }), true);

		const rows = buildRouteRows(settings, {
			agents: [
				{ id: "architect", wants: "deep" },
				{ id: "reviewer", wants: "balanced" },
				{ id: "scout", wants: "fast" },
			],
			probes: {
				connections: [
					{
						id: "litellm",
						available: true,
						healthStatus: "healthy",
						modelStates: { "node-a/qwen4": { state: "resident" }, "node-b/gemma": { state: "unloaded" } },
					},
					{ id: "codex", available: false, healthStatus: "down" },
				],
			},
		});
		const mainRow = rows[0];
		const judgeRow = rows.find((row) => row.role === "judge");
		const scoutRow = rows.find((row) => row.role === "scout");
		const reviewerRow = rows.find((row) => row.role === "reviewer");
		strictEqual(mainRow?.role, "main");
		strictEqual(mainRow?.state, "resident");
		strictEqual(mainRow?.originText, "user: main");
		strictEqual(judgeRow?.originText, "session: judge");
		strictEqual(judgeRow?.state, "cold");
		strictEqual(scoutRow?.originText, "user: agents.fast in set cloud");
		strictEqual(reviewerRow?.state, "unavailable");
		deepStrictEqual(
			rows.filter((row) => row.group === "agents").map((row) => row.role),
			["scout", "reviewer", "architect"],
		);
	});

	it("resolveSideRoute skips a side target with tools:false for comms and walks to main", () => {
		const mainConn = { id: "mainc", runtime: "openai-compat", url: "http://127.0.0.1:1", defaultModel: "big" };
		const sideConn = { id: "sidec", runtime: "openai-compat", url: "http://127.0.0.1:2", defaultModel: "tiny" };
		const caps = { chat: true, tools: true, vision: false, reasoning: false, fim: false, structuredOutputs: "none" };
		const rt = { id: "openai-compat", defaultCapabilities: caps };
		const providers = {
			list: () => [
				{
					connection: mainConn,
					runtime: rt,
					available: true,
					health: { status: "up" },
					capabilities: caps,
					probeModelCapabilities: { big: { tools: true } },
				},
				{
					connection: sideConn,
					runtime: rt,
					available: true,
					health: { status: "up" },
					capabilities: { ...caps, tools: false },
					probeModelCapabilities: { tiny: { tools: false } },
				},
			],
			getConnection: (id: string) => (id === "mainc" ? mainConn : id === "sidec" ? sideConn : null),
			getRuntime: () => rt,
		};
		const settings = { connections: [mainConn, sideConn], routes: { main: "mainc/big", side: "sidec/tiny" } };
		attachRouteLayers(settings, [buildRouteLayer("user", settings.routes), layer("default", { comms: "main" })]);
		const res = resolveSideRoute(providers as never, settings as never, "comms", { announce: false });
		strictEqual(res.status, "routed");
		deepStrictEqual(
			res.targets.map((t) => `${t.target.connection}/${t.model}`),
			["mainc/big"],
		);
		ok(res.resolution.steps.some((s) => s.target === "sidec/tiny" && s.skipped?.includes("does not support tools")));
	});

	it("resolveSideRoute accepts vision on OpenAI-compatible gateways with vision capability and refuses text-only or unsupported runtimes", () => {
		for (const runtime of ["llamacpp", "litellm", "openai-compat", "lmstudio", "vllm", "sglang", "lemonade"]) {
			strictEqual(supportsVisionSidecarRuntime(runtime), true, runtime);
		}
		for (const runtime of ["anthropic", "ollama", "claude-code", "alcf"]) {
			strictEqual(supportsVisionSidecarRuntime(runtime), false, runtime);
		}
		ok(visionSidecarRuntimeRefusal("ant", "anthropic").includes("OpenAI-compatible connection"));

		const litellmConn = {
			id: "litellm",
			runtime: "litellm",
			url: "http://127.0.0.1:4000",
			defaultModel: "node-a/qwen4-35b-a3b",
		};
		const antConn = { id: "ant", runtime: "anthropic", defaultModel: "claude-sonnet-5-5" };
		const baseCaps = { chat: true, tools: true, vision: false, reasoning: false, fim: false, structuredOutputs: "none" };
		const litellmRt = { id: "litellm", defaultCapabilities: baseCaps };
		const antRt = { id: "anthropic", defaultCapabilities: { ...baseCaps, vision: true } };
		const providers = {
			list: () => [
				{
					connection: litellmConn,
					runtime: litellmRt,
					available: true,
					health: { status: "healthy", lastCheckAt: "2026-12-10T00:00:00.000Z" },
					capabilities: baseCaps,
					probeModelCapabilities: {
						"node-a/qwen4-35b-a3b": {},
						"node-b/text-only": { vision: false },
					},
				},
				{
					connection: antConn,
					runtime: antRt,
					available: true,
					health: { status: "healthy", lastCheckAt: "2026-12-10T00:00:00.000Z" },
					capabilities: { ...baseCaps, vision: true },
				},
			],
			getConnection: (id: string) => (id === "litellm" ? litellmConn : id === "ant" ? antConn : null),
			getRuntime: (id: string) => (id === "litellm" ? litellmRt : id === "anthropic" ? antRt : null),
			knowledgeBase: {
				lookup: (modelId: string) =>
					modelId === "node-a/qwen4-35b-a3b" ? { entry: { capabilities: { vision: true } } } : null,
			},
		};
		const run = (visionRoute: string | string[]) => {
			const settings = {
				connections: [litellmConn, antConn],
				routes: { main: "litellm/node-a/qwen4-35b-a3b", vision: visionRoute },
			};
			attachRouteLayers(settings, [buildRouteLayer("user", settings.routes)]);
			return resolveSideRoute(providers as never, settings as never, "vision", { announce: false });
		};

		const routed = run("main");
		strictEqual(routed.status, "routed");
		deepStrictEqual(
			routed.targets.map((t) => `${t.target.connection}/${t.model}`),
			["litellm/node-a/qwen4-35b-a3b"],
		);

		const textOnly = run("litellm/node-b/text-only");
		strictEqual(textOnly.status, "unrouted");
		ok(textOnly.resolution.steps.some((s) => s.skipped?.includes("does not support image input")));

		const unsupported = run("ant/claude-sonnet-5-5");
		strictEqual(unsupported.status, "unrouted");
		ok(unsupported.resolution.steps.some((s) => s.skipped?.includes("OpenAI-compatible connection")));
	});
});
