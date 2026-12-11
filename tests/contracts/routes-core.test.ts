// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import {
	agentRole,
	explainRoute,
	formatRouteTarget,
	parseRouteTable,
	type RoleSpec,
	type RouteLayer,
	type RouteResolution,
	type RouteScope,
	resolveRoute,
	SIDE_ROLES,
} from "../../src/core/routes.js";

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
	it("turns a role off at the scope that says so", () => {
		const resolution = resolve(side("memory"), [layer("session", { memory: "off" }), layer("user", USER)]);
		strictEqual(resolution.status, "off");
		deepStrictEqual(resolution.targets, []);
		deepStrictEqual(explainRoute(resolution), ["memory is off [session: memory]"]);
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
});
