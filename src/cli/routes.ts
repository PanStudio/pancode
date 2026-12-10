// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * `pancode routes`: inspect, explain, edit, switch sets, and plan model-role routes across scopes.
 */

import { lstatSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { readSettings } from "../core/config.js";
import { loadDomains } from "../core/domain-loader.js";
import { EXIT_CODES } from "../core/exit-codes.js";
import { pancodeProjectRoot } from "../core/project-root.js";
import {
	formatRouteEntry,
	mainRoute,
	type RouteEntryValue,
	routeLayersOf,
	setRoute,
	type WritableRouteScope,
} from "../core/route-layers.js";
import {
	buildRouteRow,
	buildRouteRows,
	type RouteAgentDescriptor,
	type RouteProbeSnapshot,
	type RouteRow,
} from "../core/route-rows.js";
import {
	agentRole,
	formatRouteTarget,
	MAIN_ROLE,
	parseRouteTable,
	type RouteTarget,
	SIDE_ROLES,
} from "../core/routes.js";
import { safeResourceWrite } from "../core/safe-resource-write.js";
import { SettingsValidationError } from "../core/settings-issues.js";
import { readStrictLayeredSettings } from "../core/settings-layers.js";
import { validateSettings } from "../core/settings-validate.js";
import { withStateFileLockSync } from "../core/state-file-lock.js";
import { isRecord } from "../core/type-guards.js";
import {
	assertOperatorTrustWriter,
	captureProjectSurface,
	recordProjectSurfaceTrust,
} from "../core/workspace-trust.js";
import { renderYamlPreservingLayout } from "../core/yaml-preserve.js";
import { createAgentsDomainModule } from "../domains/agents/module.js";
import { isUserVisibleAgent } from "../domains/agents/spec.js";
import { ConfigDomainModule } from "../domains/config/module.js";
import { createExtensionsDomainModule } from "../domains/extensions/module.js";
import { loadSkills } from "../domains/hub/skills/loader.js";
import { ensurePancodeState } from "../domains/install/index.js";
import { readServedPlugins } from "../domains/plugins/index.js";
import { PluginsDomainModule } from "../domains/plugins/module.js";
import {
	isOrchestratorEligibleRuntime,
	planRoutes,
	type RouteInventoryAgent,
	type RoutePlan,
	type RouteStatusSnapshot,
} from "../domains/providers/index.js";
import { ProvidersDomainModule } from "../domains/providers/module.js";
import { getRuntimeRegistry } from "../domains/providers/registry.js";
import { SafetyDomainModule } from "../domains/safety/module.js";
import { jsonDocument, writeCliFailure, writeJson } from "./lib/json-out.js";
import { column, terminalColumns } from "./text-layout.js";

const HELP = `pancode routes

Inspect and edit model-role routes across user, project, and local scopes.

Usage:
  pancode routes [--json]
  pancode routes --why <role> [--json]
  pancode routes set <role> <target>... [--host <h>...] [--order listed|measured] [--scope user|project|local] [--json]
  pancode routes clear <role> [--scope user|project|local] [--json]
  pancode routes use <set> [--scope user|project|local] [--json]
  pancode routes plan [--apply] [--scope user|project|local] [--json]

Scopes:
  user      ~/.config/pancode/settings.yaml (default)
  local     .pancode/settings.local.yaml (this machine, this project)
  project   .pancode/settings.yaml (shared with the repository)
`;

type CliScope = "user" | "project" | "local";

function parseScope(raw: string | undefined): WritableRouteScope | null {
	if (raw === undefined || raw === "user") return "user";
	if (raw === "local" || raw === "project.local") return "project.local";
	if (raw === "project") return "project";
	return null;
}

function displayScope(scope: WritableRouteScope): CliScope {
	return scope === "project.local" ? "local" : scope === "project" ? "project" : "user";
}

function describeError(error: unknown): string {
	if (error instanceof SettingsValidationError)
		return error.issues.map((issue) => `${issue.path}: ${issue.message}`).join("; ");
	return error instanceof Error ? error.message : String(error);
}

/** Write one route key to the shared `.pancode/settings.yaml` under the project surface lock and trust guard. */
function writeProjectRoute(key: string, value: RouteEntryValue | null, cwd: string): void {
	const root = pancodeProjectRoot(cwd, "settings.yaml", "settings.local.yaml");
	const configDir = join(root, ".pancode");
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
		const bothAbsent = before.files.every((file) => file.text === null && file.error === undefined);
		if (before.verdict !== "trusted" && !bothAbsent) {
			throw new Error(`project settings are ${before.verdict}; review with pancode config trust settings before saving`);
		}
		const projectText = before.files[0]?.text ?? null;
		let document: Record<string, unknown> = {};
		if (projectText !== null) {
			const parsed = parseYaml(projectText);
			if (parsed !== null && parsed !== undefined) {
				if (!isRecord(parsed)) throw new Error(`${projectFile} does not hold a settings map`);
				document = structuredClone(parsed) as Record<string, unknown>;
			}
		}
		const nextRoutes: Record<string, unknown> = isRecord(document.routes) ? { ...document.routes } : {};
		if (value === null) delete nextRoutes[key];
		else nextRoutes[key] = value;
		if (Object.keys(nextRoutes).length === 0) delete document.routes;
		else document.routes = nextRoutes;

		if (key === "judge" && value !== null) {
			const user = readSettings();
			const userIds = new Set(user.connections.map((conn) => conn.id));
			const parsed = parseRouteTable({ judge: value });
			const entry = parsed.table.routes.judge;
			if (entry?.off) throw new Error("routes.judge: project settings cannot turn off the safety judge");
			const undeclared = entry?.to.find((t) => t !== "main" && !userIds.has(t.connection));
			if (undeclared && undeclared !== "main") {
				throw new Error(
					`routes.judge: project settings cannot point the safety judge at undeclared connection '${undeclared.connection}'`,
				);
			}
		}
		const validation = validateSettings(document);
		if (validation.issues.length > 0) throw new SettingsValidationError(validation.issues);

		assertOperatorTrustWriter();
		const bytes = renderYamlPreservingLayout(projectText, document);
		safeResourceWrite(projectFile, bytes, { mode: 0o600 });
		const after = captureProjectSurface(cwd, "settings");
		if (after.files[1]?.hash !== before.files[1]?.hash || after.files[0]?.text !== bytes || !after.contentHash) {
			throw new Error("project settings changed while saving; review with pancode config trust settings");
		}
		recordProjectSurfaceTrust(cwd, "settings", after.contentHash);
	});
}

function writeRouteAtScope(scope: WritableRouteScope, key: string, value: RouteEntryValue | null, cwd: string): void {
	setRoute(scope, key, value, {
		cwd,
		...(scope === "project" ? { writers: { project: writeProjectRoute } } : {}),
	});
}

interface LoadedRouteEnv {
	settings: ReturnType<typeof readStrictLayeredSettings>["settings"];
	agents: RouteAgentDescriptor[];
	inventoryAgents: RouteInventoryAgent[];
	probes: RouteProbeSnapshot;
	statuses: ReadonlyArray<RouteStatusSnapshot>;
	stop: () => Promise<void>;
}

async function loadRouteEnv(cwd: string): Promise<LoadedRouteEnv> {
	ensurePancodeState();
	const loaded = await loadDomains([
		ConfigDomainModule,
		SafetyDomainModule,
		ProvidersDomainModule,
		createExtensionsDomainModule({ servedPlugins: readServedPlugins }),
		PluginsDomainModule,
		createAgentsDomainModule({ loadSkills }),
	]);
	try {
		const settings = readStrictLayeredSettings(cwd).settings;
		const providers = loaded.getContract("providers");
		const agentsContract = loaded.getContract("agents");
		const visibleSpecs = agentsContract ? agentsContract.listSpecs().filter(isUserVisibleAgent) : [];
		const agents: RouteAgentDescriptor[] = visibleSpecs.map((spec) => ({
			id: spec.id,
			wants: spec.latencyClass,
		}));
		const inventoryAgents: RouteInventoryAgent[] = visibleSpecs.map((spec) => ({
			id: spec.id,
			wants: spec.latencyClass,
			capabilityClass: spec.capabilityClass,
		}));
		const statuses = providers ? providers.list() : [];
		const probes: RouteProbeSnapshot = {
			connections: statuses.map((status) => ({
				id: status.connection.id,
				available: status.available,
				healthStatus: status.health.status,
				modelStates: status.discoveredModelStates ?? null,
			})),
		};
		return {
			settings,
			agents,
			inventoryAgents,
			probes,
			statuses,
			stop: () => loaded.stop(),
		};
	} catch (error) {
		await loaded.stop();
		throw error;
	}
}

function formatTable(rows: ReadonlyArray<RouteRow>, activeSet: string | null): string {
	const width = terminalColumns();
	const lines: string[] = [];
	if (activeSet !== null) lines.push(`Active route set: ${activeSet}`);
	const roleW = Math.max(8, ...rows.map((row) => row.role.length)) + 2;
	const stateW = 12;
	const remaining = Math.max(30, width - roleW - stateW);
	const targetW = Math.max(20, Math.floor(remaining * 0.52));
	const originW = Math.max(14, remaining - targetW);
	lines.push(`${column("ROLE", roleW - 2)}  ${column("TARGET", targetW - 2)}  ${column("SOURCE", originW - 2)}  STATE`);
	for (const row of rows) {
		const target = row.fallbacks.length > 0 ? `${row.targetText} (+${row.fallbacks.length})` : row.targetText;
		const hostNote = row.hosts.length > 0 ? ` [${row.hosts.join(",")}]` : "";
		const origin = `${row.originText}${hostNote}`;
		lines.push(
			`${column(row.role, roleW - 2)}  ${column(target, targetW - 2)}  ${column(origin, originW - 2)}  ${row.state ?? ""}`.trimEnd(),
		);
	}
	return `${lines.join("\n")}\n`;
}

function findRoleSpec(role: string, agents: ReadonlyArray<RouteAgentDescriptor>) {
	if (role === "main") return MAIN_ROLE;
	const side = SIDE_ROLES.find((spec) => spec.id === role);
	if (side !== undefined) return side;
	const agent = agents.find((item) => item.id === role);
	return agentRole(role, agent?.wants ?? "balanced");
}

function inferMainTarget(env: LoadedRouteEnv): RouteTarget | null {
	const existing = mainRoute(env.settings);
	if (existing !== null) return existing;
	const registry = getRuntimeRegistry();
	for (const conn of env.settings.connections) {
		const runtime = registry.get(conn.runtime);
		if (runtime !== null && !isOrchestratorEligibleRuntime(runtime)) continue;
		const status = env.statuses.find((item) => item.connection.id === conn.id);
		const model = conn.defaultModel ?? status?.discoveredModels[0] ?? null;
		if (model !== null) return { connection: conn.id, model, thinkingLevel: null };
	}
	return null;
}

function formatPlanOutput(plan: RoutePlan): string {
	const lines: string[] = [];
	if (plan.main !== null) lines.push(`main -> ${formatRouteTarget(plan.main)}`);
	for (const [role, entry] of Object.entries(plan.table.routes)) {
		const formatted = formatRouteEntry(entry);
		const text =
			typeof formatted === "string"
				? formatted
				: Array.isArray(formatted)
					? formatted.join(", ")
					: JSON.stringify(formatted);
		const reason = plan.reasons[role];
		lines.push(`${role} -> ${text}${reason ? `  (${reason})` : ""}`);
	}
	if (plan.pendingProposals.length > 0) {
		lines.push("", "Metered suggestions (pin manually with `pancode routes set`):");
		for (const proposal of plan.pendingProposals) {
			lines.push(`  ${proposal.role} -> ${formatRouteTarget(proposal.target)}  (${proposal.reason})`);
		}
	}
	if (plan.unrouted.length > 0) {
		lines.push("", "Unrouted:");
		for (const item of plan.unrouted) {
			lines.push(`  ${item.role}: ${item.reason}`);
		}
	}
	return lines.length === 0
		? "No routes to plan; configure a connection first with `pancode configure`.\n"
		: `${lines.join("\n")}\n`;
}

async function runSet(args: ReadonlyArray<string>, cwd: string): Promise<number> {
	const json = args.includes("--json");
	if (args.includes("--help") || args.includes("-h")) {
		process.stdout.write(HELP);
		return EXIT_CODES.success;
	}
	const positionals: string[] = [];
	const hosts: string[] = [];
	let order: "listed" | "measured" | undefined;
	let rawScope: string | undefined;
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i] as string;
		if (arg === "--json") continue;
		if (arg === "--host") {
			const val = args[i + 1];
			if (!val) {
				writeCliFailure({ path: ["routes", "set"], slug: "usage", message: "--host requires a host id", json });
				return EXIT_CODES.notStarted;
			}
			hosts.push(
				...val
					.split(",")
					.map((item) => item.trim())
					.filter(Boolean),
			);
			i += 1;
			continue;
		}
		if (arg === "--order") {
			const val = args[i + 1];
			if (val !== "listed" && val !== "measured") {
				writeCliFailure({ path: ["routes", "set"], slug: "usage", message: "--order takes listed or measured", json });
				return EXIT_CODES.notStarted;
			}
			order = val;
			i += 1;
			continue;
		}
		if (arg === "--scope") {
			rawScope = args[i + 1];
			if (!rawScope) {
				writeCliFailure({
					path: ["routes", "set"],
					slug: "usage",
					message: "--scope requires user, project, or local",
					json,
				});
				return EXIT_CODES.notStarted;
			}
			i += 1;
			continue;
		}
		if (arg.startsWith("-")) {
			writeCliFailure({ path: ["routes", "set"], slug: "unknown_flag", message: `unknown flag: ${arg}`, json });
			return EXIT_CODES.notStarted;
		}
		positionals.push(arg);
	}
	const scope = parseScope(rawScope);
	if (scope === null) {
		writeCliFailure({ path: ["routes", "set"], slug: "usage", message: "--scope takes user, project, or local", json });
		return EXIT_CODES.notStarted;
	}
	const [role, ...targets] = positionals;
	if (!role || (targets.length === 0 && hosts.length === 0)) {
		writeCliFailure({
			path: ["routes", "set"],
			slug: "usage",
			message:
				"usage: pancode routes set <role> <target>... [--host <h>...] [--order listed|measured] [--scope user|project|local]",
			json,
		});
		return EXIT_CODES.notStarted;
	}
	const entryValue: RouteEntryValue =
		hosts.length === 0 && (order === undefined || order === "listed")
			? targets.length === 1
				? (targets[0] as string)
				: targets
			: {
					...(targets.length === 1 ? { to: targets[0] as string } : targets.length > 1 ? { to: targets } : {}),
					...(hosts.length === 1 ? { host: hosts[0] as string } : hosts.length > 1 ? { host: hosts } : {}),
					...(order !== undefined ? { order } : {}),
				};
	try {
		writeRouteAtScope(scope, role, entryValue, cwd);
		if (json) writeJson(process.stdout, jsonDocument({ role, value: entryValue, scope: displayScope(scope) }));
		else process.stdout.write(`Saved routes.${role} (${displayScope(scope)}).\n`);
		return EXIT_CODES.success;
	} catch (error) {
		writeCliFailure({ path: ["routes", "set"], slug: "usage", message: describeError(error), json });
		return EXIT_CODES.notStarted;
	}
}

async function runClear(args: ReadonlyArray<string>, cwd: string): Promise<number> {
	const json = args.includes("--json");
	if (args.includes("--help") || args.includes("-h")) {
		process.stdout.write(HELP);
		return EXIT_CODES.success;
	}
	const positionals: string[] = [];
	let rawScope: string | undefined;
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i] as string;
		if (arg === "--json") continue;
		if (arg === "--scope") {
			rawScope = args[i + 1];
			if (!rawScope) {
				writeCliFailure({
					path: ["routes", "clear"],
					slug: "usage",
					message: "--scope requires user, project, or local",
					json,
				});
				return EXIT_CODES.notStarted;
			}
			i += 1;
			continue;
		}
		if (arg.startsWith("-")) {
			writeCliFailure({ path: ["routes", "clear"], slug: "unknown_flag", message: `unknown flag: ${arg}`, json });
			return EXIT_CODES.notStarted;
		}
		positionals.push(arg);
	}
	const scope = parseScope(rawScope);
	if (scope === null) {
		writeCliFailure({ path: ["routes", "clear"], slug: "usage", message: "--scope takes user, project, or local", json });
		return EXIT_CODES.notStarted;
	}
	const role = positionals[0];
	if (!role || positionals.length !== 1) {
		writeCliFailure({
			path: ["routes", "clear"],
			slug: "usage",
			message: "usage: pancode routes clear <role> [--scope user|project|local]",
			json,
		});
		return EXIT_CODES.notStarted;
	}
	try {
		writeRouteAtScope(scope, role, null, cwd);
		if (json) writeJson(process.stdout, jsonDocument({ role, cleared: true, scope: displayScope(scope) }));
		else process.stdout.write(`Cleared routes.${role} (${displayScope(scope)}).\n`);
		return EXIT_CODES.success;
	} catch (error) {
		writeCliFailure({ path: ["routes", "clear"], slug: "usage", message: describeError(error), json });
		return EXIT_CODES.notStarted;
	}
}

async function runUse(args: ReadonlyArray<string>, cwd: string): Promise<number> {
	const json = args.includes("--json");
	if (args.includes("--help") || args.includes("-h")) {
		process.stdout.write(HELP);
		return EXIT_CODES.success;
	}
	const positionals: string[] = [];
	let rawScope: string | undefined;
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i] as string;
		if (arg === "--json") continue;
		if (arg === "--scope") {
			rawScope = args[i + 1];
			if (!rawScope) {
				writeCliFailure({
					path: ["routes", "use"],
					slug: "usage",
					message: "--scope requires user, project, or local",
					json,
				});
				return EXIT_CODES.notStarted;
			}
			i += 1;
			continue;
		}
		if (arg.startsWith("-")) {
			writeCliFailure({ path: ["routes", "use"], slug: "unknown_flag", message: `unknown flag: ${arg}`, json });
			return EXIT_CODES.notStarted;
		}
		positionals.push(arg);
	}
	const scope = parseScope(rawScope);
	if (scope === null) {
		writeCliFailure({ path: ["routes", "use"], slug: "usage", message: "--scope takes user, project, or local", json });
		return EXIT_CODES.notStarted;
	}
	const name = positionals[0];
	if (!name || positionals.length !== 1) {
		writeCliFailure({
			path: ["routes", "use"],
			slug: "usage",
			message: "usage: pancode routes use <set> [--scope user|project|local]",
			json,
		});
		return EXIT_CODES.notStarted;
	}
	try {
		const layered = readStrictLayeredSettings(cwd).settings;
		const defined = Object.keys(layered.routeSets ?? {});
		if (!defined.includes(name)) {
			writeCliFailure({
				path: ["routes", "use"],
				slug: "not_found",
				message: `no route set named '${name}'; defined: ${defined.join(", ") || "none"}`,
				json,
			});
			return EXIT_CODES.failed;
		}
		writeRouteAtScope(scope, "use", name, cwd);
		if (json) writeJson(process.stdout, jsonDocument({ use: name, scope: displayScope(scope) }));
		else process.stdout.write(`Active route set: ${name} (${displayScope(scope)}).\n`);
		return EXIT_CODES.success;
	} catch (error) {
		writeCliFailure({ path: ["routes", "use"], slug: "usage", message: describeError(error), json });
		return EXIT_CODES.notStarted;
	}
}

async function runPlan(args: ReadonlyArray<string>, cwd: string): Promise<number> {
	const json = args.includes("--json");
	if (args.includes("--help") || args.includes("-h")) {
		process.stdout.write(HELP);
		return EXIT_CODES.success;
	}
	let apply = false;
	let rawScope: string | undefined;
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i] as string;
		if (arg === "--json") continue;
		if (arg === "--apply") {
			apply = true;
			continue;
		}
		if (arg === "--scope") {
			rawScope = args[i + 1];
			if (!rawScope) {
				writeCliFailure({
					path: ["routes", "plan"],
					slug: "usage",
					message: "--scope requires user, project, or local",
					json,
				});
				return EXIT_CODES.notStarted;
			}
			i += 1;
			continue;
		}
		writeCliFailure({
			path: ["routes", "plan"],
			slug: arg.startsWith("-") ? "unknown_flag" : "usage",
			message: arg.startsWith("-") ? `unknown flag: ${arg}` : `unexpected argument: ${arg}`,
			json,
		});
		return EXIT_CODES.notStarted;
	}
	const scope = parseScope(rawScope);
	if (scope === null) {
		writeCliFailure({ path: ["routes", "plan"], slug: "usage", message: "--scope takes user, project, or local", json });
		return EXIT_CODES.notStarted;
	}
	let env: LoadedRouteEnv | null = null;
	try {
		env = await loadRouteEnv(cwd);
		const main = inferMainTarget(env);
		const registry = getRuntimeRegistry();
		const plan = planRoutes({
			settings: env.settings,
			main,
			statuses: env.statuses,
			runtimeFor: (id) => registry.get(id),
			agents: env.inventoryAgents,
		});
		const applied: string[] = [];
		if (apply) {
			if (plan.main !== null) {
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
					routes: Object.fromEntries(
						Object.entries(plan.table.routes).map(([role, entry]) => [role, formatRouteEntry(entry)]),
					),
					reasons: plan.reasons,
					proposals: plan.pendingProposals.map((item) => ({
						role: item.role,
						target: formatRouteTarget(item.target),
						reason: item.reason,
					})),
					unrouted: plan.unrouted,
					...(apply ? { applied, scope: displayScope(scope) } : {}),
				}),
			);
		} else {
			process.stdout.write(formatPlanOutput(plan));
			if (apply) {
				process.stdout.write(
					applied.length > 0
						? `Applied ${applied.length} route${applied.length === 1 ? "" : "s"} (${displayScope(scope)}).\n`
						: "Nothing to apply.\n",
				);
			}
		}
		return EXIT_CODES.success;
	} catch (error) {
		writeCliFailure({ path: ["routes", "plan"], slug: "io", message: describeError(error), json });
		return EXIT_CODES.failed;
	} finally {
		await env?.stop();
	}
}

export async function runRoutesCommand(args: ReadonlyArray<string>, cwd = process.cwd()): Promise<number> {
	const first = args[0];
	if (first === "set") return runSet(args.slice(1), cwd);
	if (first === "clear") return runClear(args.slice(1), cwd);
	if (first === "use") return runUse(args.slice(1), cwd);
	if (first === "plan") return runPlan(args.slice(1), cwd);

	const json = args.includes("--json");
	if (args.includes("--help") || args.includes("-h")) {
		process.stdout.write(HELP);
		return EXIT_CODES.success;
	}
	let whyRole: string | undefined;
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i] as string;
		if (arg === "--json") continue;
		if (arg === "--why") {
			whyRole = args[i + 1];
			if (!whyRole) {
				writeCliFailure({ path: ["routes"], slug: "usage", message: "--why requires a role name", json });
				return EXIT_CODES.notStarted;
			}
			i += 1;
			continue;
		}
		writeCliFailure({
			path: ["routes"],
			slug: arg.startsWith("-") ? "unknown_flag" : "unknown_command",
			message: arg.startsWith("-") ? `unknown flag: ${arg}` : `unknown routes subcommand: ${arg}`,
			json,
		});
		return EXIT_CODES.notStarted;
	}

	let env: LoadedRouteEnv | null = null;
	try {
		env = await loadRouteEnv(cwd);
		const activeSet =
			routeLayersOf(env.settings).find((layer) => layer.set !== undefined)?.set?.name ??
			(typeof env.settings.routes.use === "string" ? env.settings.routes.use : null);
		if (whyRole !== undefined) {
			const spec = findRoleSpec(whyRole, env.agents);
			const row = buildRouteRow(env.settings, spec, { probes: env.probes });
			if (json) writeJson(process.stdout, jsonDocument({ row, explanation: row.explanation }));
			else process.stdout.write(`${row.explanation.join("\n")}\n`);
			return EXIT_CODES.success;
		}
		const rows = buildRouteRows(env.settings, { agents: env.agents, probes: env.probes });
		if (json) {
			writeJson(
				process.stdout,
				jsonDocument({
					activeSet,
					routeSets: Object.keys(env.settings.routeSets ?? {}),
					rows,
				}),
			);
		} else {
			process.stdout.write(formatTable(rows, activeSet));
		}
		return EXIT_CODES.success;
	} catch (error) {
		writeCliFailure({ path: ["routes"], slug: "io", message: describeError(error), json });
		return EXIT_CODES.failed;
	} finally {
		await env?.stop();
	}
}
