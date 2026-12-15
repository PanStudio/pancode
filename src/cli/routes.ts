// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** `pancode routes`: inspect, explain, edit, switch sets, and plan model-role routes across scopes. */

import { lstatSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { readSettings } from "../core/config.js";
import { loadDomains } from "../core/domain-loader.js";
import { EXIT_CODES } from "../core/exit-codes.js";
import { pancodeProjectRoot } from "../core/project-root.js";
import {
	formatRouteEntry,
	type RouteEntryValue,
	routeOf,
	routeWriteShadows,
	setRoute,
	type WritableRouteScope,
} from "../core/route-layers.js";
import {
	buildRouteRow,
	buildRouteTableSnapshot,
	findRoleSpec,
	formatRouteEntryText,
	formatRowOrigin,
	formatRowTarget,
	inferPlanMain,
	type RouteRow,
	routeConnectionLookup,
} from "../core/route-rows.js";
import { formatRouteTarget, parseRouteTable, ROLE_WANTS, SIDE_ROLES } from "../core/routes.js";
import { safeResourceWrite } from "../core/safe-resource-write.js";
import { closestKnownKey, SettingsValidationError } from "../core/settings-issues.js";
import { readStrictLayeredSettings } from "../core/settings-layers.js";
import { validateSettings } from "../core/settings-validate.js";
import { withStateFileLockSync } from "../core/state-file-lock.js";
import { isRecord } from "../core/type-guards.js";
import { dataClassWord } from "../core/views/data-class-words.js";
import {
	assertOperatorTrustWriter,
	captureProjectSurface,
	recordProjectSurfaceTrust,
} from "../core/workspace-trust.js";
import { renderYamlPreservingLayout } from "../core/yaml-preserve.js";
import { discoverAgentRecipes } from "../domains/agents/index.js";
import { createAgentsDomainModule } from "../domains/agents/module.js";
import { isUserVisibleAgent } from "../domains/agents/spec.js";
import { ConfigDomainModule } from "../domains/config/module.js";
import { createMeasuredRouteOrderer } from "../domains/dispatch/index.js";
import { createExtensionsDomainModule } from "../domains/extensions/module.js";
import { loadSkills } from "../domains/hub/skills/loader.js";
import { ensurePancodeState } from "../domains/install/index.js";
import { readServedPlugins } from "../domains/plugins/index.js";
import { PluginsDomainModule } from "../domains/plugins/module.js";
import {
	isOrchestratorEligibleRuntime,
	offeredAsChatModel,
	type ProvidersContract,
	planRoutes,
	type RouteInventoryAgent,
	type RoutePlan,
	type RouteStatusSnapshot,
	routeTableOptions,
} from "../domains/providers/index.js";
import { ProvidersDomainModule } from "../domains/providers/module.js";
import { getRuntimeRegistry } from "../domains/providers/registry.js";
import { SafetyDomainModule } from "../domains/safety/module.js";
import { type FlagDeclarations, parseCommandFlags } from "./lib/flags.js";
import { leafUsage } from "./lib/help.js";
import { jsonDocument, writeCliFailure, writeJson } from "./lib/json-out.js";
import type { ErrorSlug } from "./lib/slugs.js";
import { leaves as routesLeaves } from "./specs/routes.js";
import { column, displayWidth, terminalColumns } from "./text-layout.js";

const HELP = `pancode routes

Inspect and edit model-role routes across user, project, and local scopes.

Usage:
  pancode routes [--json]
  pancode routes --why <role> [--json]
  pancode ${leafUsage(routesLeaves, "routes set")}
  pancode ${leafUsage(routesLeaves, "routes clear")}
  pancode ${leafUsage(routesLeaves, "routes use")}
  pancode ${leafUsage(routesLeaves, "routes plan")}

Scopes:
  user      ~/.config/pancode/settings.yaml (default)
  local     .pancode/settings.local.yaml (this machine, this project)
  project   .pancode/settings.yaml (shared with the repository)
`;

const SCOPE_FLAGS = {
	json: { kind: "boolean" },
	help: { kind: "boolean", short: "h" },
	scope: { kind: "value" },
} as const satisfies FlagDeclarations;

const SCOPE_MAP: Readonly<Record<string, WritableRouteScope>> = {
	user: "user",
	local: "project.local",
	"project.local": "project.local",
	project: "project",
};

const displayScope = (scope: WritableRouteScope): "user" | "project" | "local" =>
	scope === "project.local" ? "local" : scope === "project" ? "project" : "user";

const describeError = (error: unknown): string =>
	error instanceof SettingsValidationError
		? error.issues.map((issue) => `${issue.path}: ${issue.message}`).join("; ")
		: error instanceof Error
			? error.message
			: String(error);

function fail(path: ReadonlyArray<string>, slug: ErrorSlug, message: string, json: boolean, code: number): number {
	writeCliFailure({ path, slug, message, json });
	return code;
}

/** Write one route key to the shared `.pancode/settings.yaml` under the project surface lock and trust guard. */
function writeProjectRoute(key: string, value: RouteEntryValue | null, cwd: string): void {
	const configDir = join(pancodeProjectRoot(cwd, "settings.yaml", "settings.local.yaml"), ".pancode");
	const projectFile = join(configDir, "settings.yaml");
	for (const candidate of [configDir, projectFile, join(configDir, "settings.local.yaml")]) {
		try {
			if (lstatSync(candidate).isSymbolicLink()) throw new Error(`project settings path is a symlink: ${candidate}`);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
	withStateFileLockSync(projectFile, () => {
		const before = captureProjectSurface(cwd, "settings");
		const bothAbsent = before.files.every((f) => f.text === null && f.error === undefined);
		if (before.verdict !== "trusted" && !bothAbsent)
			throw new Error(`project settings are ${before.verdict}; review with pancode config trust settings before saving`);
		const projectText = before.files[0]?.text ?? null;
		const parsed = projectText !== null ? parseYaml(projectText) : null;
		if (parsed !== null && parsed !== undefined && !isRecord(parsed))
			throw new Error(`${projectFile} does not hold a settings map`);
		const document: Record<string, unknown> = isRecord(parsed)
			? (structuredClone(parsed) as Record<string, unknown>)
			: {};
		const nextRoutes: Record<string, unknown> = isRecord(document.routes) ? { ...document.routes } : {};
		if (value === null) delete nextRoutes[key];
		else nextRoutes[key] = value;
		if (Object.keys(nextRoutes).length === 0) delete document.routes;
		else document.routes = nextRoutes;

		if ((key === "judge" || key === "side") && value !== null) {
			const userIds = new Set(readSettings().connections.map((c) => c.id));
			const table = parseRouteTable(nextRoutes).table;
			const entry = table.routes[key];
			const mainUndeclared =
				Array.isArray(document.connections) ||
				(table.routes.main?.to.some((t) => t !== "main" && !userIds.has(t.connection)) ?? false);
			if (entry?.off) throw new Error(`routes.${key}: project settings cannot turn off the safety judge`);
			for (const target of entry?.to ?? []) {
				if (target === "main" ? mainUndeclared : !userIds.has(target.connection))
					throw new Error(`routes.${key}: project settings can point the safety judge only at a user-declared connection`);
			}
		}
		const validation = validateSettings(document);
		if (validation.issues.length > 0) throw new SettingsValidationError(validation.issues);
		assertOperatorTrustWriter();
		const bytes = renderYamlPreservingLayout(projectText, document);
		safeResourceWrite(projectFile, bytes, { mode: 0o600 });
		const after = captureProjectSurface(cwd, "settings");
		if (after.files[1]?.hash !== before.files[1]?.hash || after.files[0]?.text !== bytes || !after.contentHash)
			throw new Error("project settings changed while saving; review with pancode config trust settings");
		recordProjectSurfaceTrust(cwd, "settings", after.contentHash);
	});
}

const writeRouteAtScope = (scope: WritableRouteScope, key: string, value: RouteEntryValue | null, cwd: string): void =>
	setRoute(scope, key, value, { cwd, ...(scope === "project" ? { writers: { project: writeProjectRoute } } : {}) });

const ROUTES_LIVE_PROBE_TIMEOUT_MS = 3_000;

interface LoadedRouteEnv {
	settings: ReturnType<typeof readStrictLayeredSettings>["settings"];
	agents: RouteInventoryAgent[];
	statuses: ReadonlyArray<RouteStatusSnapshot>;
	knowledgeBase?: ProvidersContract["knowledgeBase"];
}

async function withRouteEnv(
	cwd: string,
	path: ReadonlyArray<string>,
	json: boolean,
	run: (env: LoadedRouteEnv) => number,
	options: { live?: boolean } = {},
): Promise<number> {
	ensurePancodeState();
	const loaded = await loadDomains([
		ConfigDomainModule,
		SafetyDomainModule,
		createExtensionsDomainModule({ servedPlugins: readServedPlugins }),
		PluginsDomainModule,
		createAgentsDomainModule({ loadSkills }),
		ProvidersDomainModule,
	]);
	try {
		const providers = loaded.getContract("providers");
		if (options.live === true && providers !== undefined) {
			try {
				await providers.probeAllLive({
					reasoning: false,
					signal: AbortSignal.timeout(ROUTES_LIVE_PROBE_TIMEOUT_MS),
				});
			} catch {
				// Best-effort live catalog refresh: fall back to static/cached statuses when a probe times out or fails.
			}
		}
		const visible = loaded.getContract("agents")?.listSpecs().filter(isUserVisibleAgent) ?? [];
		const statuses = providers?.list() ?? [];
		return run({
			settings: readStrictLayeredSettings(cwd).settings,
			agents: visible.map((s) => ({ id: s.id, wants: s.latencyClass, capabilityClass: s.capabilityClass })),
			statuses,
			...(providers?.knowledgeBase !== undefined ? { knowledgeBase: providers.knowledgeBase } : {}),
		});
	} catch (error) {
		return fail(path, "io", describeError(error), json, EXIT_CODES.failed);
	} finally {
		await loaded.stop();
	}
}

function formatTable(
	rows: ReadonlyArray<RouteRow>,
	activeSet: string | null,
	isTty = process.stdout.isTTY === true,
): string {
	const dataText = (r: RouteRow): string => (r.dataClass !== undefined ? dataClassWord(r.dataClass) : "");
	const roleW = Math.max(8, ...rows.map((r) => displayWidth(r.role))) + 2;
	const dataW = Math.max(4, ...rows.map((r) => displayWidth(dataText(r)))) + 2;
	let targetW: number;
	let originW: number;
	let showData: boolean;
	if (isTty) {
		const remaining = Math.max(30, terminalColumns() - roleW - 12);
		const baseTargetW = Math.max(20, Math.floor(remaining * 0.52));
		const naturalTargetW = Math.max(6, ...rows.map((r) => displayWidth(formatRowTarget(r)))) + 2;
		const minTargetW = Math.max(20, Math.min(baseTargetW, naturalTargetW));
		if (remaining - dataW >= minTargetW + 14) {
			showData = true;
			const afterData = remaining - dataW;
			targetW = Math.max(minTargetW, Math.min(baseTargetW, afterData - 14));
			originW = Math.max(14, afterData - targetW);
		} else {
			// Drop the DATA column whole on narrow terminals so TARGET keeps its width and class words are never clipped mid-word (#50).
			showData = false;
			targetW = baseTargetW;
			originW = Math.max(14, remaining - targetW);
		}
	} else {
		// Redirected or piped output keeps full target, data, and source text without 80-column truncation.
		showData = true;
		targetW = Math.max(6, ...rows.map((r) => displayWidth(formatRowTarget(r)))) + 2;
		originW = Math.max(6, ...rows.map((r) => displayWidth(formatRowOrigin(r)))) + 2;
	}
	const header = showData
		? `${column("ROLE", roleW - 2)}  ${column("TARGET", targetW - 2)}  ${column("DATA", dataW - 2)}  ${column("SOURCE", originW - 2)}  STATE`
		: `${column("ROLE", roleW - 2)}  ${column("TARGET", targetW - 2)}  ${column("SOURCE", originW - 2)}  STATE`;
	return `${[
		...(activeSet !== null ? [`Active route set: ${activeSet}`] : []),
		header,
		...rows.map((r) =>
			(showData
				? `${column(r.role, roleW - 2)}  ${column(formatRowTarget(r), targetW - 2)}  ${column(dataText(r), dataW - 2)}  ${column(formatRowOrigin(r), originW - 2)}  ${r.state ?? ""}`
				: `${column(r.role, roleW - 2)}  ${column(formatRowTarget(r), targetW - 2)}  ${column(formatRowOrigin(r), originW - 2)}  ${r.state ?? ""}`
			).trimEnd(),
		),
	].join("\n")}\n`;
}

function formatPlanOutput(plan: RoutePlan): string {
	const lines = [
		...(plan.main ? [`main -> ${formatRouteTarget(plan.main)}`] : []),
		...Object.entries(plan.table.routes).map(
			([role, entry]) =>
				`${role} -> ${formatRouteEntryText(entry)}${plan.reasons[role] ? `  (${plan.reasons[role]})` : ""}`,
		),
		...(plan.pendingProposals.length > 0
			? [
					"",
					"Suggestions to confirm, metered or Hosted (pin manually with `pancode routes set`):",
					...plan.pendingProposals.map((p) => `  ${p.role} -> ${formatRouteTarget(p.target)}  (${p.reason})`),
				]
			: []),
		...(plan.unrouted.length > 0 ? ["", "Unrouted:", ...plan.unrouted.map((u) => `  ${u.role}: ${u.reason}`)] : []),
	];
	return lines.length === 0
		? "No routes to plan; configure a connection first with `pancode configure`.\n"
		: `${lines.join("\n")}\n`;
}

function parseScoped<const D extends FlagDeclarations>(
	path: ReadonlyArray<string>,
	args: ReadonlyArray<string>,
	extra: D,
) {
	if (args.includes("--help") || args.includes("-h")) {
		process.stdout.write(HELP);
		return { ok: false as const, code: EXIT_CODES.success };
	}
	const parsed = parseCommandFlags(args, { ...SCOPE_FLAGS, ...extra });
	if (!parsed.ok)
		return {
			ok: false as const,
			code: fail(path, parsed.slug, parsed.message, args.includes("--json"), EXIT_CODES.notStarted),
		};
	const json = parsed.flags.json === true;
	const rawScope = parsed.flags.scope as string | undefined;
	const scope = rawScope === undefined ? "user" : SCOPE_MAP[rawScope];
	if (scope === undefined)
		return {
			ok: false as const,
			code: fail(path, "usage", "--scope takes user, project, or local", json, EXIT_CODES.notStarted),
		};
	return {
		ok: true as const,
		json,
		scope,
		flags: parsed.flags as Record<string, unknown>,
		positional: parsed.positional,
	};
}

const KNOWN_STATIC_ROUTE_KEYS: ReadonlyArray<string> = [
	"main",
	"side",
	"agents",
	...ROLE_WANTS.map((want) => `agents.${want}`),
	...SIDE_ROLES.map((spec) => spec.id),
];

function unknownRouteKeyWarning(
	key: string,
	settings: ReturnType<typeof readStrictLayeredSettings>["settings"],
	cwd: string,
): string | null {
	if (key === "use" || key.startsWith("task.")) return null;
	const known = new Set<string>(KNOWN_STATIC_ROUTE_KEYS);
	for (const recipe of discoverAgentRecipes(loadSkills, cwd)) known.add(recipe.id);
	for (const peer of settings.integrations.externalAgents?.entries ?? []) known.add(peer.id);
	if (known.has(key)) return null;
	const suggestion = closestKnownKey(key, [...known]);
	return suggestion !== null
		? `Warning: '${key}' is not a known role or agent id (did you mean '${suggestion}'?).`
		: `Warning: '${key}' is not a known role or agent id.`;
}

function runWriteSubcommand(sub: "set" | "clear" | "use", args: ReadonlyArray<string>, cwd: string): number {
	const path = ["routes", sub];
	const parsed = parseScoped(
		path,
		args,
		sub === "set" ? { host: { kind: "value", repeatable: true }, order: { kind: "value" } } : {},
	);
	if (!parsed.ok) return parsed.code;
	const { json, scope, flags, positional } = parsed;
	let key: string;
	let value: RouteEntryValue | null;
	let payload: Record<string, unknown>;
	let summary: string;

	if (sub === "set") {
		const order = flags.order as string | undefined;
		if (order !== undefined && order !== "listed" && order !== "measured")
			return fail(path, "usage", "--order takes listed or measured", json, EXIT_CODES.notStarted);
		const hosts = ((flags.host as string[] | undefined) ?? []).flatMap((v) =>
			v
				.split(",")
				.map((s) => s.trim())
				.filter(Boolean),
		);
		const [role, ...targets] = positional;
		if (!role || (targets.length === 0 && hosts.length === 0))
			return fail(
				path,
				"usage",
				"usage: pancode routes set <role> <target>... [--host <h>...] [--order listed|measured] [--scope user|project|local]",
				json,
				EXIT_CODES.notStarted,
			);
		key = role;
		value =
			hosts.length === 0 && (order === undefined || order === "listed")
				? targets.length === 1
					? (targets[0] as string)
					: targets
				: {
						...(targets.length === 1 ? { to: targets[0] as string } : targets.length > 1 ? { to: targets } : {}),
						...(hosts.length === 1 ? { host: hosts[0] as string } : hosts.length > 1 ? { host: hosts } : {}),
						...(order !== undefined ? { order } : {}),
					};
		payload = { role, value, scope: displayScope(scope) };
		summary = `Saved routes.${role} (${displayScope(scope)}).`;
	} else if (sub === "clear") {
		if (positional.length !== 1)
			return fail(
				path,
				"usage",
				"usage: pancode routes clear <role> [--scope user|project|local]",
				json,
				EXIT_CODES.notStarted,
			);
		key = positional[0] as string;
		value = null;
		payload = { role: key, cleared: true, scope: displayScope(scope) };
		summary = `Cleared routes.${key} (${displayScope(scope)}).`;
	} else {
		if (positional.length !== 1)
			return fail(
				path,
				"usage",
				"usage: pancode routes use <set> [--scope user|project|local]",
				json,
				EXIT_CODES.notStarted,
			);
		const name = positional[0] as string;
		try {
			const defined = Object.keys(readStrictLayeredSettings(cwd).settings.routeSets ?? {});
			if (!defined.includes(name))
				return fail(
					path,
					"not_found",
					`no route set named '${name}'; defined: ${defined.join(", ") || "none"}`,
					json,
					EXIT_CODES.failed,
				);
		} catch (error) {
			return fail(path, "usage", describeError(error), json, EXIT_CODES.notStarted);
		}
		key = "use";
		value = name;
		payload = { use: name, scope: displayScope(scope) };
		summary = `Active route set: ${name} (${displayScope(scope)}).`;
	}

	try {
		writeRouteAtScope(scope, key, value, cwd);
		const afterSettings = readStrictLayeredSettings(cwd).settings;
		const shadows = value === null ? [] : routeWriteShadows(afterSettings, scope, key);
		const warning = sub === "set" ? unknownRouteKeyWarning(key, afterSettings, cwd) : null;
		if (json) {
			writeJson(
				process.stdout,
				jsonDocument({
					...payload,
					...(shadows.length > 0 ? { shadowedBy: shadows } : {}),
					...(warning !== null ? { warning } : {}),
				}),
			);
		} else {
			const lines = [summary];
			if (shadows.length > 0) lines.push(`Overridden here by ${shadows.join(", ")}.`);
			if (warning !== null) lines.push(warning);
			process.stdout.write(`${lines.join("\n")}\n`);
		}
		return EXIT_CODES.success;
	} catch (error) {
		return fail(path, "usage", describeError(error), json, EXIT_CODES.notStarted);
	}
}

async function runPlan(args: ReadonlyArray<string>, cwd: string): Promise<number> {
	const path = ["routes", "plan"];
	const parsed = parseScoped(path, args, { apply: { kind: "boolean" } });
	if (!parsed.ok) return parsed.code;
	const { json, scope, flags, positional } = parsed;
	if (positional.length > 0)
		return fail(path, "usage", `unexpected argument: ${positional[0]}`, json, EXIT_CODES.notStarted);
	const apply = flags.apply === true;
	return withRouteEnv(cwd, path, json, (env) => {
		const registry = getRuntimeRegistry();
		const statusById = new Map(env.statuses.map((s) => [s.connection.id, s]));
		const plan = planRoutes({
			settings: env.settings,
			main: inferPlanMain(
				env.settings,
				env.statuses,
				(id) => {
					const rt = registry.get(id);
					return rt === null || (isOrchestratorEligibleRuntime(rt) && rt.defaultCapabilities.chat !== false);
				},
				(connectionId, modelId) => {
					const status = statusById.get(connectionId);
					const caps =
						status?.discoveredModelsSource === "probe" || status?.discoveredModelsSource === "cache"
							? status.probeModelCapabilities?.[modelId]
							: undefined;
					return offeredAsChatModel(modelId, caps);
				},
			),
			statuses: env.statuses,
			runtimeFor: (id) => registry.get(id),
			agents: env.agents,
			...(env.knowledgeBase !== undefined ? { knowledgeBase: env.knowledgeBase } : {}),
		});
		const applied: string[] = [];
		if (apply) {
			// A routed or explicitly disabled main is the operator's own: rewriting it from an inferred target would drop
			// fallbacks, overwrite `off`, or copy a narrower scope's main into this one.
			if (plan.main !== null && routeOf(env.settings, "main").status === "unrouted") {
				writeRouteAtScope(scope, "main", formatRouteTarget(plan.main), cwd);
				applied.push("main");
			}
			for (const [role, entry] of Object.entries(plan.table.routes)) {
				writeRouteAtScope(scope, role, formatRouteEntry(entry), cwd);
				applied.push(role);
			}
		}
		if (json) {
			writeJson(
				process.stdout,
				jsonDocument({
					main: plan.main ? formatRouteTarget(plan.main) : null,
					routes: Object.fromEntries(Object.entries(plan.table.routes).map(([r, e]) => [r, formatRouteEntry(e)])),
					reasons: plan.reasons,
					proposals: plan.pendingProposals.map((p) => ({
						role: p.role,
						target: formatRouteTarget(p.target),
						reason: p.reason,
					})),
					unrouted: plan.unrouted,
					...(apply ? { applied, scope: displayScope(scope) } : {}),
				}),
			);
		} else {
			process.stdout.write(formatPlanOutput(plan));
			if (apply)
				process.stdout.write(
					applied.length > 0
						? `Applied ${applied.length} route${applied.length === 1 ? "" : "s"} (${displayScope(scope)}).\n`
						: "Nothing to apply.\n",
				);
		}
		return EXIT_CODES.success;
	});
}

export async function runRoutesCommand(args: ReadonlyArray<string>, cwd = process.cwd()): Promise<number> {
	const first = args[0];
	if (first === "set" || first === "clear" || first === "use") return runWriteSubcommand(first, args.slice(1), cwd);
	if (first === "plan") return runPlan(args.slice(1), cwd);
	if (args.includes("--help") || args.includes("-h")) {
		process.stdout.write(HELP);
		return EXIT_CODES.success;
	}
	const parsed = parseCommandFlags(args, {
		json: { kind: "boolean" },
		help: { kind: "boolean", short: "h" },
		why: { kind: "value" },
	});
	if (!parsed.ok) return fail(["routes"], parsed.slug, parsed.message, args.includes("--json"), EXIT_CODES.notStarted);
	const json = parsed.flags.json === true;
	if (parsed.positional.length > 0)
		return fail(
			["routes"],
			"unknown_command",
			`unknown routes subcommand: ${parsed.positional[0]}`,
			json,
			EXIT_CODES.notStarted,
		);
	const whyRole = parsed.flags.why;
	return withRouteEnv(
		cwd,
		["routes"],
		json,
		(env) => {
			const orderMeasured = createMeasuredRouteOrderer();
			const registry = getRuntimeRegistry();
			const options = {
				...routeTableOptions(env),
				connectionFor: routeConnectionLookup(env.settings.connections, (id) => registry.get(id)?.tier),
				orderMeasured,
			};
			if (whyRole !== undefined) {
				const row = buildRouteRow(env.settings, findRoleSpec(whyRole, env.agents), options);
				if (json) writeJson(process.stdout, jsonDocument({ row, explanation: row.explanation }));
				else process.stdout.write(`${row.explanation.join("\n")}\n`);
				return EXIT_CODES.success;
			}
			const snapshot = buildRouteTableSnapshot(env.settings, options);
			if (json) writeJson(process.stdout, jsonDocument(snapshot));
			else process.stdout.write(formatTable(snapshot.rows, snapshot.activeSet));
			return EXIT_CODES.success;
		},
		{ live: true },
	);
}
