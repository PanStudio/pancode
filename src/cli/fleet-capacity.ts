// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * `pancode fleet capacity`: whether a workload would fit here, from what PanCode already recorded (#107).
 *
 * Viewing starts nothing and writes nothing: no SSH, quota poll, model call, reservation or dispatch, no lock file and
 * no new directory. Every reader below is the lock-free, create-nothing form of the one admission or telemetry uses;
 * the judgement is `evaluateCapacity`'s alone.
 */

import { statfsSync } from "node:fs";
import { cpus, loadavg, totalmem } from "node:os";
import { dirname, resolve } from "node:path";
import { codexAccountScope } from "../core/codex-account.js";
import type { PancodeSettings } from "../core/config.js";
import { isOllamaCloudModel } from "../core/data-class.js";
import { EXIT_CODES } from "../core/exit-codes.js";
import { isLoopbackUrl } from "../core/project-connection-urls.js";
import { agentsRoute, mainRoute, targetWithDefaultModel } from "../core/route-layers.js";
import { parseRouteTarget, type RouteTarget } from "../core/routes.js";
import { readLayeredSettings } from "../core/settings-layers.js";
import { pancodeStatePath } from "../core/xdg.js";
import { createSharedPollReader } from "../domains/dispatch/bundle-quota.js";
import {
	type CapacityObservations,
	type CapacitySnapshot,
	evaluateCapacity,
	type Headroom,
	HOST_RESOURCES,
	type HostObservation,
	type HostResource,
	type QuotaLogin,
	type RouteObservation,
	readingIsOfLogin,
	type WorkloadNeed,
} from "../domains/dispatch/capacity-check.js";
import { capacityDrainRefusal, observeCapacityUse } from "../domains/dispatch/capacity-lease.js";
import { inspectFleetHosts } from "../domains/dispatch/fleet-hosts.js";
import { fleetConnectionHash } from "../domains/dispatch/fleet-preflight.js";
import {
	connectionRequiresAuth,
	openAuthStorage,
	resolveAuthConnection,
	resolveRuntimeAuthConnection,
} from "../domains/providers/auth/index.js";
import { readConnectionCheck } from "../domains/providers/connection-check-record.js";
import { readConnectionModelSnapshot } from "../domains/providers/connection-model-cache.js";
import { isConnectionEligibleRuntime } from "../domains/providers/eligibility.js";
import { endpointCapacityFor, resolveEndpointCapacities } from "../domains/providers/endpoint-capacity.js";
import { readDiscoveredEndpointSlots } from "../domains/providers/endpoint-slots-store.js";
import type { ConnectionDescriptor, RuntimeDescriptor } from "../domains/providers/index.js";
import { getRuntimeRegistry } from "../domains/providers/registry.js";
import { registerBuiltinRuntimes } from "../domains/providers/runtimes/builtins.js";
import { DEFAULT_QUOTA_CACHE_TTL_MS } from "../domains/quota/cache.js";
import type { QuotaReading } from "../domains/quota/index.js";
import { quotaReadingFromSnapshot, readingAccount } from "../domains/quota/reading.js";
import { quotaProviderIdForRuntime } from "../domains/quota/registry.js";
import {
	createLocalCapacitySampler,
	observeHostCapacityFacts,
	resolveGlobalConcurrency,
} from "../domains/scheduling/local-capacity.js";
import { loadHostQuotaRecordsAsync } from "../domains/telemetry/telemetry-source.js";
import { endpointIdentityHash } from "../lib/worker-wire/protocol.js";
import { formatColumns } from "./argv.js";
import { parseCommandFlags } from "./lib/flags.js";
import { leafUsage } from "./lib/help.js";
import { writeCliFailure, writeJson } from "./lib/json-out.js";
import { leaves as fleetLeaves } from "./specs/fleet.js";

const PATH = ["fleet", "capacity"] as const;

const HELP = `pancode ${leafUsage(fleetLeaves, "fleet capacity")}

Say whether a workload would fit, from cached observations only. Nothing starts and nothing is
written: no SSH, quota poll, model call, reservation or dispatch. Each requirement answers fits,
blocked or unknown with a reason; missing or stale data is unknown. The answer grants no authority,
and dispatch admission decides again when work starts.

  --workers <n>         workers at once, each with one inference request (default 1)
  --disk <size>         free disk the workload needs, such as 20GB (sizes are powers of 1024)
  --memory <size>       free memory it needs
  --cpus <n>            idle CPUs it needs
  --gpus <n>            free GPUs it needs
  --vram <size>         free GPU memory it needs
  --path <dir>          where it writes; its volume is the one measured (default: this directory)
  --host <id>           check this host alone (default: the agents route's hosts, else every host)
  --route <conn/model>  check this inference route (default: the agents route, else the main route)
  --json                print the versioned snapshot
`;

const UNMEASURED: Headroom = { total: null, free: null };

/** The volume `target` is on or would be created on. Only a missing path moves the question to its parent. */
function diskHeadroom(target: string): Headroom {
	for (let path = resolve(target); ; path = dirname(path)) {
		try {
			const { blocks, bavail, bsize } = statfsSync(path);
			return { total: blocks * bsize, free: bavail * bsize };
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT" || path === dirname(path)) return UNMEASURED;
		}
	}
}

function observeLocalHost(
	facts: ReturnType<typeof observeHostCapacityFacts>,
	slots: HostObservation["slots"],
	target: string,
	at: string,
): HostObservation {
	// Windows reports a load average of zero whatever the load is, so there it measures nothing.
	const idle = process.platform === "win32" ? null : Math.max(0, cpus().length - (loadavg()[0] ?? 0));
	return {
		id: "local",
		observedAt: at,
		project: { eligible: true, reason: null },
		reachable: { value: true, at },
		slots,
		resources: {
			disk: diskHeadroom(target),
			memory: {
				total: totalmem(),
				free: Math.min(facts.availableMemoryBytes, facts.cgroupAvailableBytes ?? Number.POSITIVE_INFINITY),
			},
			cpu: { total: facts.cpus, free: idle === null ? null : Math.floor(Math.min(facts.cpus, idle)) },
			gpu: UNMEASURED,
			vram: UNMEASURED,
		},
	};
}

/**
 * Every remote host, with its recorded check only while that is about the address the settings name now. An unreachable
 * host's own reason quotes ssh, which can name the login and address, so this one is fixed.
 */
function inspectRemoteHosts(projectRoot: string) {
	return inspectFleetHosts(projectRoot, {}).map(({ host, record: last, eligible, reason, offlineAt }) => {
		const record = last?.connectionHash === fleetConnectionHash(host) ? last : null;
		const why =
			last !== null && record === null
				? "this host's last check was of another address, worker entry or PanCode version"
				: offlineAt !== null || record?.checks.reachable === false
					? "this host could not be reached"
					: null;
		const again = `; run 'pancode fleet hosts test ${host.id} --record'`;
		return { host, record, eligible, offlineAt, reason: why === null ? reason : `${why}${again}` };
	});
}
type RemoteHost = ReturnType<typeof inspectRemoteHosts>[number];

/** A recorded check counts what a host has, never what is free, so a remote host's headroom stays unmeasured. */
function observeRemoteHosts(
	remotes: ReadonlyArray<RemoteHost>,
	used: Readonly<Record<string, number>> | undefined,
): HostObservation[] {
	const total = (value: number | null | undefined): Headroom => ({ total: value ?? null, free: null });
	return remotes.map(({ host, record, eligible, reason, offlineAt }) => ({
		id: host.id,
		observedAt: record?.checkedAt ?? null,
		project: { eligible, reason },
		reachable:
			offlineAt !== null
				? { value: false, at: offlineAt }
				: record === null
					? null
					: { value: record.checks.reachable, at: record.checkedAt },
		slots: { limit: host.maxWorkers, used: used === undefined ? null : (used[host.id] ?? 0) },
		resources: {
			disk: UNMEASURED,
			memory: total(record?.resources?.totalMemoryBytes),
			cpu: total(record?.resources?.cpuCount),
			gpu: total(record?.resources?.gpuCount),
			vram: total(record?.resources?.vramBytes),
		},
	}));
}

const newest = <T>(items: ReadonlyArray<T | null | undefined>, at: (item: T) => string): T | null =>
	items.reduce<T | null>((held, item) => (item != null && (held === null || at(item) > at(held)) ? item : held), null);

/** The quota login a connection spends, the same for every alias of it; null when its runtime reports no quota. */
function quotaLogin(connection: ConnectionDescriptor, runtime: RuntimeDescriptor | null): string | null {
	const provider = runtime === null ? null : quotaProviderIdForRuntime(runtime.id);
	if (runtime === null || provider === null) return null;
	const credential = resolveAuthConnection(connection, runtime).providerId;
	return credential === resolveRuntimeAuthConnection(runtime).providerId ? provider : `${provider}:${credential}`;
}

/** What each remote host's own check found at a loopback address, where the server is that host's and not this one's. */
function loopbackChecks(
	remotes: ReadonlyArray<RemoteHost>,
	connection: ConnectionDescriptor,
	runtime: RuntimeDescriptor | null,
	model: string | null,
): RouteObservation["elsewhere"] {
	const { url } = connection;
	const loopback = url === undefined ? runtime?.tier === "local-native" : isLoopbackUrl(url);
	return new Map(
		(loopback ? remotes : []).map(({ host, record }) => {
			const fact = record?.connections.find(
				(entry) => entry.connectionId === connection.id && entry.endpointIdentityHash === endpointIdentityHash(url),
			);
			const serves =
				fact?.reachable === "false" ? "false" : fact?.wireModelId === model ? fact?.modelAvailable : "unknown";
			const said = fact !== undefined && (serves === "true" || serves === "false");
			return [host.id, said ? { at: fact.probedAt, serves: serves === "true" } : null];
		}),
	);
}

/** The routes this workload would use, with the newest quota reading of each account they spend. */
async function observeRoutes(
	settings: PancodeSettings,
	asked: RouteTarget | null,
	remotes: ReadonlyArray<RemoteHost>,
	used: Readonly<Record<string, number>> | undefined,
	nowMs: number,
): Promise<Pick<CapacityObservations, "routes" | "unrouted" | "readings">> {
	const registry = getRuntimeRegistry();
	if (registry.list().length === 0) registerBuiltinRuntimes(registry);
	const store = openAuthStorage();
	const status = (connection: ConnectionDescriptor, runtime: RuntimeDescriptor) =>
		store.statusForConnection(resolveAuthConnection(connection, runtime), { includeFallback: false });
	const polled = createSharedPollReader({
		providers: { auth: { statusForConnection: status, getStored: (id) => store.get(id) ?? null } },
		nowMs,
	});
	// A journal that cannot be read leaves the allowance to the shared poll, or unknown.
	const journaled = await loadHostQuotaRecordsAsync(pancodeStatePath(), nowMs - DEFAULT_QUOTA_CACHE_TTL_MS).catch(
		() => [],
	);
	const streamed = journaled.flatMap((record) => (record.k === "quota.read" ? [record.data] : []));

	const agents = agentsRoute(settings).resolution;
	// Agents with no route of their own are checked on main's; an agents route that is off sends nothing anywhere.
	const main = agents.status === "unrouted" ? mainRoute(settings) : null;
	const targets = asked !== null ? [asked] : main !== null ? [main] : agents.targets;
	const rows = targets.map((target) => {
		const { connection: id, model } = targetWithDefaultModel(settings, target);
		const connection = settings.connections.find((entry) => entry.id === id) ?? null;
		const runtime = connection === null ? null : registry.get(connection.runtime);
		return { id, model, connection, runtime, login: connection === null ? null : quotaLogin(connection, runtime) };
	});

	const readings = new Map<string, QuotaReading>();
	const pools = new Map<string, string>();
	for (const { login, connection, runtime } of rows) {
		if (login === null || connection === null || runtime === null || pools.has(login)) continue;
		const snapshot = polled(connection, runtime);
		const poll =
			snapshot?.fetchedAt == null
				? null
				: quotaReadingFromSnapshot(snapshot, snapshot.fetchedAt, DEFAULT_QUOTA_CACHE_TTL_MS);
		const auth = status(connection, runtime);
		const stored = auth.source === "stored-oauth" ? store.get(auth.providerId) : undefined;
		const spent: QuotaLogin = {
			provider: quotaProviderIdForRuntime(runtime.id),
			connections: rows.filter((row) => row.login === login).map((row) => row.id),
			storedAt: stored?.updatedAt ?? null,
			account: stored?.type === "oauth" ? (readingAccount(codexAccountScope(stored.access)).account ?? null) : null,
			pseudonym: poll?.accountPseudonym ?? null,
		};
		const reading = newest(
			[poll, ...streamed.filter((entry) => readingIsOfLogin(entry, spent))],
			(entry) => entry.observedAt,
		);
		// Two logins of one account carry one pseudonym, which the reading already holds; deriving it here could write a key.
		const pool = reading?.accountPseudonym ?? `login:${login}`;
		pools.set(login, pool);
		const held = newest([readings.get(pool), reading], (entry) => entry.observedAt);
		if (held !== null) readings.set(pool, held);
	}

	const priors = readDiscoveredEndpointSlots({ nowMs });
	const limits = resolveEndpointCapacities({
		statuses: [],
		connections: settings.connections,
		runtimeFor: (runtimeId) => registry.get(runtimeId),
	});
	const routes = rows.map(({ id, model, connection, runtime, login }): RouteObservation => {
		if (connection === null)
			return {
				connection: id,
				model,
				refusal: `connection ${id} is not configured`,
				doubt: null,
				answered: [],
				elsewhere: new Map(),
				allowance: null,
				endpoint: null,
			};
		const own = endpointCapacityFor({ connection, runtime }, priors);
		const limit = own === null ? null : (limits[own.key] ?? own);
		const pool = login === null ? undefined : pools.get(login);
		const auth =
			runtime !== null && connectionRequiresAuth(connection, runtime) ? status(connection, runtime) : undefined;
		// An unreadable store reads as no credential at all, which is not the same answer.
		const unread = auth?.available === false && auth.refused !== true && store.damageReason() !== null;
		const refusal =
			runtime !== null && !isConnectionEligibleRuntime(runtime)
				? `runtime ${connection.runtime} serves no dispatched worker`
				: model === null
					? `connection ${id} has no default model and the route names none`
					: auth?.available === false && !unread
						? `connection ${id} has no usable credential${auth.detail === null ? "" : `: ${auth.detail}`}`
						: null;
		const check = readConnectionCheck(connection, { nowMs });
		const listing = readConnectionModelSnapshot(connection, { nowMs });
		const ownServer = runtime?.tier === "local-native" && !(connection.runtime === "ollama" && isOllamaCloudModel(model));
		return {
			connection: id,
			model,
			refusal,
			doubt: unread ? "the stored credentials could not be read; 'pancode doctor' says why" : null,
			answered: [
				...(check === null ? [] : [{ at: check.answeredAt, models: [check.model] }]),
				...(listing === null ? [] : [{ at: listing.observedAt, models: listing.models }]),
			],
			elsewhere: loopbackChecks(remotes, connection, runtime, model),
			allowance: pool !== undefined ? { pool } : ownServer ? "own-server" : null,
			endpoint:
				limit === null
					? null
					: {
							key: limit.key,
							limit: limit.limit,
							used: used === undefined ? null : (used[limit.key] ?? 0),
							basis: limit.source === "override" ? "stated" : limit.source === "local-native-default" ? "assumed" : "measured",
						},
		};
	});
	const unrouted =
		agents.status === "unrouted" && settings.connections.length > 0
			? "no route is set, and a session picks one only when it starts; name one with --route"
			: null;
	return { routes, unrouted, readings };
}

interface CapacityQuestion {
	project: string;
	target: string;
	need: WorkloadNeed;
	host: string | null;
	route: RouteTarget | null;
}

/** Null when the asked host is not configured. */
async function readCapacity(question: CapacityQuestion): Promise<CapacitySnapshot | null> {
	const { project, target, need } = question;
	const nowMs = Date.now();
	const { settings, issues } = readLayeredSettings(project);
	// A session refuses to start on any fault of the user's own file; another file that cannot be read at all hides as much.
	const unsettled = issues.some(({ origin, kind, notice }) => !notice && (origin === "user" || kind !== undefined))
		? "the settings could not be read; 'pancode doctor' says why"
		: null;
	const concurrency = settings.fleet.concurrency;
	let use: ReturnType<typeof observeCapacityUse> | null = null;
	try {
		use = observeCapacityUse(nowMs);
	} catch {
		// A store admission would refuse to read leaves every slot count unknown.
	}
	const facts = observeHostCapacityFacts();
	const local = createLocalCapacitySampler({ observe: () => facts, activeLocalWorkers: () => use?.runningHere ?? 0 });
	const slots = { limit: local.resolve(concurrency).limit, used: use === null ? null : (use.hosts.local ?? 0) };
	const remotes = inspectRemoteHosts(project);
	const hosts = [
		observeLocalHost(facts, slots, target, new Date(nowMs).toISOString()),
		...observeRemoteHosts(remotes, use?.hosts),
	];
	if (question.host !== null && unsettled === null && !hosts.some((host) => host.id === question.host)) return null;
	const routed = agentsRoute(settings).hosts;
	return evaluateCapacity({
		nowMs,
		project,
		unsettled,
		target,
		need,
		placement: question.host !== null ? [question.host] : routed.length > 0 ? routed : hosts.map((host) => host.id),
		admission: {
			limit: resolveGlobalConcurrency(concurrency),
			used: use?.global ?? null,
			draining: use?.drain ? capacityDrainRefusal("admission", use.drain) : null,
		},
		hosts,
		...(unsettled === null
			? await observeRoutes(settings, question.route, remotes, use?.endpoints, nowMs)
			: { routes: [], unrouted: unsettled, readings: new Map() }),
	});
}

function parseCount(text: string): number | null {
	const value = /^\d+$/u.test(text) ? Number(text) : 0;
	return Number.isSafeInteger(value) && value > 0 ? value : null;
}

/** `20GB`, `512MiB` or a bare byte count; every unit is a power of 1024. */
function parseSize(text: string): number | null {
	const match = /^(\d+(?:\.\d+)?)([kmgt]?)(?:i?b)?$/iu.exec(text);
	if (match === null) return null;
	const bytes = Math.ceil(Number(match[1]) * 1024 ** " kmgt".indexOf((match[2] || " ").toLowerCase()));
	return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : null;
}

function printSnapshot(snapshot: CapacitySnapshot): string {
	const { requirements, inference } = snapshot;
	const pools = inference.pools.map(
		(pool) =>
			`${pool.connections.join(", ")}: ${pool.allowance} allowance, ${pool.reason}${pool.connections.length > 1 ? " (one quota, counted once)" : ""}`,
	);
	return [
		`This workload: ${snapshot.status}`,
		formatColumns([
			["REQUIREMENT", "ANSWER", "WHERE", "WHY"],
			...requirements.map((check) => [check.requirement, check.status, check.host ?? "-", check.reason]),
		]).trimEnd(),
		"",
		`Hosts: ${snapshot.hosts.map((host) => `${host.id} ${host.status}`).join(", ")}`,
		`Routes: ${inference.routes.map((route) => `${route.connection}/${route.model} ${route.status}`).join(", ") || "none"}`,
		...pools,
		"",
		snapshot.notice,
		"",
	].join("\n");
}

export async function runFleetCapacity(args: ReadonlyArray<string>): Promise<number> {
	if (args.includes("--help") || args.includes("-h")) {
		process.stdout.write(HELP);
		return EXIT_CODES.success;
	}
	const parsed = parseCommandFlags(args, {
		json: { kind: "boolean" },
		workers: { kind: "value" },
		disk: { kind: "value" },
		memory: { kind: "value" },
		cpus: { kind: "value" },
		gpus: { kind: "value" },
		vram: { kind: "value" },
		path: { kind: "value" },
		host: { kind: "value" },
		route: { kind: "value" },
	});
	const json = parsed.ok ? parsed.flags.json === true : args.includes("--json");
	const usage = (message: string): number => {
		writeCliFailure({ path: PATH, slug: "usage", message, json });
		return EXIT_CODES.notStarted;
	};
	if (!parsed.ok) return usage(parsed.message);
	const { flags, positional } = parsed;
	if (positional.length > 0) return usage(`unexpected argument: ${positional[0]}`);
	const asked: Record<HostResource, [flag: string, text: string | undefined, parse: (text: string) => number | null]> = {
		disk: ["--disk", flags.disk, parseSize],
		memory: ["--memory", flags.memory, parseSize],
		cpu: ["--cpus", flags.cpus, parseCount],
		gpu: ["--gpus", flags.gpus, parseCount],
		vram: ["--vram", flags.vram, parseSize],
	};
	const need: WorkloadNeed = { workers: 1, resources: {} };
	for (const resource of HOST_RESOURCES) {
		const [flag, text, parse] = asked[resource];
		if (text === undefined) continue;
		const value = parse(text);
		if (value === null)
			return usage(`${flag} takes ${parse === parseSize ? "a size such as 20GB" : "a whole number above zero"}`);
		need.resources[resource] = value;
	}
	if (flags.workers !== undefined) {
		const workers = parseCount(flags.workers);
		if (workers === null) return usage("--workers takes a whole number above zero");
		need.workers = workers;
	}
	const route = flags.route === undefined ? null : parseRouteTarget(flags.route);
	if (flags.route !== undefined && route === null) return usage("--route takes <connection>/<model>");
	let snapshot: CapacitySnapshot | null;
	try {
		const project = process.cwd();
		const target = resolve(project, flags.path ?? ".");
		snapshot = await readCapacity({ project, target, need, host: flags.host ?? null, route });
	} catch (error) {
		writeCliFailure({ path: PATH, slug: "io", message: error instanceof Error ? error.message : String(error), json });
		return EXIT_CODES.failed;
	}
	if (snapshot === null) return usage(`unknown fleet host '${flags.host}'; use 'pancode fleet hosts list'`);
	if (json) writeJson(process.stdout, snapshot);
	else process.stdout.write(printSnapshot(snapshot));
	return EXIT_CODES.success;
}
