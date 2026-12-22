// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Who does what: the jobs PanCode gives to a model, in plain names and in the groups a person thinks in.
 *
 * Every surface that shows routes by job reads its names, its grouping and the plan of a save from here. The route keys
 * and the resolver stay in `routes.ts`; this module only arranges what `route-rows.ts` resolved.
 */

import {
	formatRouteEntry,
	type RouteEntryValue,
	type RouteSettingsView,
	type RouteTableRaw,
	type RouteWriteValue,
	routeLayersOf,
	type SetRouteOptions,
	setRoute,
	setRoutes,
	type WritableRouteScope,
} from "./route-layers.js";
import {
	type BuildRouteRowsOptions,
	buildRouteRow,
	buildRouteRows,
	buildRouteTableSnapshot,
	type RouteRow,
	setupInUse,
	setupWords,
} from "./route-rows.js";
import {
	agentRole,
	entriesFor,
	formatRouteTarget,
	MAIN_ROLE,
	parseRouteTarget,
	ROUTE_SCOPES,
	type RoleSpec,
	type RoleVerb,
	type RouteEntry,
	type RouteScope,
	routeKeys,
	SIDE_ROLES,
} from "./routes.js";
import { countNoun } from "./views/count-words.js";

export const JOB_SECTIONS = [
	{ id: "talk", label: "You talk to" },
	{ id: "agents", label: "Your agents" },
	{ id: "background", label: "Behind the scenes" },
] as const;
type JobSection = (typeof JOB_SECTIONS)[number]["id"];

/** Where a choice on the screen lands. The other writable levels stay reachable through clear. */
export const JOB_LEVELS = [
	{ scope: "session", label: "This session" },
	{ scope: "project.local", label: "This folder" },
	{ scope: "user", label: "Everywhere" },
] as const;
export type JobLevel = (typeof JOB_LEVELS)[number]["scope"];

const SCOPE_WORDS: Readonly<Record<RouteScope, string>> = {
	call: "the launch command",
	session: "this session",
	team: "this team",
	thread: "this thread",
	"project.local": "this folder",
	project: "this folder's shared settings",
	user: "everywhere",
	default: "PanCode's own choice",
};

interface JobSpec {
	readonly id: string;
	readonly label: string;
	readonly section: JobSection;
	/** Agents of this latency class are the group's members. */
	readonly agents?: RoleSpec["wants"];
}

const JOB_SPECS: ReadonlyArray<JobSpec> = [
	{ id: "main", label: "Main chat", section: "talk" },
	{ id: "agents.fast", label: "Quick helpers", section: "agents", agents: "fast" },
	{ id: "agents.balanced", label: "Builders", section: "agents", agents: "balanced" },
	{ id: "agents.deep", label: "Deep thinkers", section: "agents", agents: "deep" },
	{ id: "memory", label: "Memory", section: "background" },
	{ id: "compaction", label: "Compaction", section: "background" },
	{ id: "judge", label: "Safety judge", section: "background" },
	{ id: "vision", label: "Image reading", section: "background" },
	{ id: "embed", label: "Search by meaning", section: "background" },
	{ id: "small", label: "Small jobs", section: "background" },
];

/** The members of Small jobs. No route key covers exactly these, so a save names each. */
const SMALL_JOB_LABELS: Readonly<Record<string, string>> = {
	triage: "Message triage",
	title: "Session titles",
	suggest: "Next-prompt ideas",
	decide: "Quick decisions",
	comms: "Voice and phone",
};

/** One line of the screen: a job, or a group of jobs with its members. */
export interface JobRow {
	/** The route key the job answers to; `small` is a group without one. */
	readonly id: string;
	readonly label: string;
	readonly section: JobSection;
	/** What decides the job. For a group, what most of its members run on. */
	readonly row: RouteRow;
	readonly members: ReadonlyArray<JobRow>;
	/** "2 differ": members that run on another model than the group shows. */
	readonly differ: string | null;
	/** Where the job is pinned, unless the summary says it for most jobs. */
	readonly pins: string | null;
}

export interface JobTable {
	readonly jobs: ReadonlyArray<JobRow>;
	readonly rows: ReadonlyArray<RouteRow>;
	/** "24 jobs covered", "all pinned for this folder", "3 models used", "1 off", "Setup: local": the line above the list. */
	readonly summary: ReadonlyArray<string>;
}

const roleOf = (id: string, wants: RoleSpec["wants"]): RoleSpec =>
	SIDE_ROLES.find((spec) => spec.id === id) ?? agentRole(id, wants);

/** The roles a job stands for when a model is checked against it. */
export function jobRoles(job: JobRow): RoleSpec[] {
	if (job.id === "small") return job.members.flatMap(jobRoles);
	if (job.id === "main") return [MAIN_ROLE];
	return [roleOf(job.id, job.row.wants)];
}

/** What most members run on. The group's own row speaks when no other target is more common. */
function commonRow(own: RouteRow | null, members: ReadonlyArray<JobRow>): RouteRow {
	const counts = new Map<string, number>();
	for (const { row } of members) counts.set(row.targetText, (counts.get(row.targetText) ?? 0) + 1);
	const most = Math.max(0, ...counts.values());
	if (own !== null && (counts.get(own.targetText) ?? 0) === most) return own;
	return members.find(({ row }) => counts.get(row.targetText) === most)?.row ?? (own as RouteRow);
}

export function buildJobTable(settings: RouteSettingsView, options: BuildRouteRowsOptions = {}): JobTable {
	const rows = buildRouteRows(settings, options);
	const common = commonPinLevel(rows);
	const leaf = (row: RouteRow, label: string, section: JobSection): JobRow => ({
		id: row.role,
		label,
		section,
		row,
		members: [],
		differ: null,
		pins: pinWords([row], common),
	});
	const jobs = JOB_SPECS.flatMap((spec): JobRow[] => {
		if (spec.agents === undefined && spec.id !== "small") {
			const row = rows.find((item) => item.role === spec.id);
			return row === undefined ? [] : [leaf(row, spec.label, spec.section)];
		}
		const members = rows
			.filter((row) =>
				spec.agents !== undefined
					? row.group === "agents" && row.wants === spec.agents && row.role !== spec.id
					: Object.hasOwn(SMALL_JOB_LABELS, row.role),
			)
			.map((row) => leaf(row, SMALL_JOB_LABELS[row.role] ?? row.role, spec.section));
		const own = spec.agents === undefined ? null : buildRouteRow(settings, agentRole(spec.id, spec.agents), options);
		const row = commonRow(own, members);
		const differ = members.filter((member) => member.row.targetText !== row.targetText).length;
		return [
			{
				id: spec.id,
				label: spec.label,
				section: spec.section,
				row,
				members,
				differ: differ > 0 ? `${differ} ${differ === 1 ? "differs" : "differ"}` : null,
				pins: pinWords(members.length > 0 ? members.map((member) => member.row) : [row], common),
			},
		];
	});
	const routed = rows.filter((row) => row.status === "routed" && row.target !== null);
	const unrouted = rows.filter((row) => row.status === "unrouted").length;
	const setup = setupInUse(settings, rows);
	const share = jobs.some((job) => job.pins !== null) ? "mostly" : "all";
	const summary = [
		`${countNoun(routed.length, "job")} covered`,
		...(common !== null ? [`${share} pinned ${levelWords(common)}`] : []),
		`${countNoun(new Set(routed.map((row) => row.target?.model ?? row.target?.connection)).size, "model")} used`,
		`${rows.filter((row) => row.status === "off").length} off`,
		...(unrouted > 0 ? [`${unrouted} without a model`] : []),
		...(setup !== null ? [`Setup: ${setupWords(setup)}`] : []),
	];
	return { jobs, rows, summary };
}

/** "for this session", "for this folder" or "everywhere". */
export const levelWords = (scope: RouteScope): string =>
	scope === "user" ? SCOPE_WORDS.user : `for ${SCOPE_WORDS[scope]}`;

const PIN_LEVELS = ["session", "project.local"] as const;
type PinLevel = (typeof PIN_LEVELS)[number];

const pinLevelOf = ({ origin }: RouteRow): PinLevel | null =>
	PIN_LEVELS.find((scope) => origin?.scope === scope && origin.set === undefined) ?? null;

/** The level that pins most jobs, which a list says once instead of on every row; null when no level does. */
function commonPinLevel(rows: ReadonlyArray<RouteRow>): PinLevel | null {
	const decided = rows.filter((row) => row.origin !== null);
	return (
		PIN_LEVELS.find((level) => decided.filter((row) => pinLevelOf(row) === level).length * 2 > decided.length) ?? null
	);
}

/**
 * "pinned for this session", or how many of a group are; null when neither the session nor the folder pins it. With a
 * `common` level, the jobs pinned there go unsaid and the others say where their model comes from.
 */
function pinWords(rows: ReadonlyArray<RouteRow>, common: PinLevel | null): string | null {
	const counts = new Map<string, number>();
	for (const level of [...PIN_LEVELS, null]) {
		if (level === common) continue;
		for (const row of rows) {
			if (row.origin === null || pinLevelOf(row) !== level) continue;
			const words = level === null ? jobOriginWords(row) : `pinned ${levelWords(level)}`;
			counts.set(words, (counts.get(words) ?? 0) + 1);
		}
	}
	const parts = [...counts].map(([words, count]) => (count === rows.length ? words : `${count} ${words}`));
	return parts.length > 0 ? parts.join(", ") : null;
}

const VERB_WORDS: Readonly<Record<RoleVerb, string>> = {
	chat: "chat",
	decide: "typed decisions",
	embed: "embeddings",
};

/** "does not support embeddings": why a connection or a model with none of a role's verbs cannot do it. */
export const lacksVerbWords = (role: RoleSpec): string =>
	`does not support ${role.verbs.map((verb) => VERB_WORDS[verb]).join(" or ")}`;

/** Whether a model can do a job, and how well it suits it, in a few words. */
export interface ModelFit {
	/** Why it cannot, or null when it can. */
	readonly refusal: string | null;
	/** Why it suits the job; for a refusal, the refusal without the connection or model it opens on. */
	readonly reason: string;
	/** Lower suits the job better. */
	readonly rank: number;
}

export const cannotDoJob = (refusal = "cannot do this job"): ModelFit => ({
	refusal,
	reason: refusal.replace(/^(?:connection|model) \S+ (?:\([^)]*\) )?/u, ""),
	rank: Number.POSITIVE_INFINITY,
});

/** Where a row's model comes from, in words. */
export function jobOriginWords(row: Pick<RouteRow, "origin">): string {
	if (row.origin === null) return "no level names a model";
	const { scope, set } = row.origin;
	if (scope === "default") return SCOPE_WORDS.default;
	const where = levelWords(scope);
	return set !== undefined ? `from Setup ${set}, chosen ${where}` : `set ${where}`;
}

/** The pins of a job, a group's members included, that `scope` holds itself. A Setup's entries are not pins. */
export function jobPinsAt(settings: RouteSettingsView, job: JobRow, scope: RouteScope): Array<[string, RouteEntry]> {
	const own = routeLayersOf(settings, { includeDefault: false }).find(
		(layer) => layer.scope === scope && layer.received !== true,
	)?.table.routes;
	const keys = [...(job.id === "small" ? [] : [job.id]), ...job.members.map((member) => member.id)];
	return keys.flatMap((key): Array<[string, RouteEntry]> => {
		const entry = own !== undefined && Object.hasOwn(own, key) ? own[key] : undefined;
		return entry === undefined ? [] : [[key, entry]];
	});
}

/** "Replaces 2 pins for this folder.", said before a save, or null when it replaces none. */
export const replacesWords = (pins: number, scope: RouteScope): string | null =>
	pins > 0 ? `Replaces ${countNoun(pins, "pin")} ${levelWords(scope)}.` : null;

/** Where one level's entry for a key places its job: the entry is the level's own, else its Setup's. */
function hostsAt(settings: RouteSettingsView, level: JobLevel, key: string): ReadonlyArray<string> {
	const layers = routeLayersOf(settings, { includeDefault: false }).filter(({ scope }) => scope === level);
	return [...entriesFor([key], layers)][0]?.entry.hosts ?? [];
}

/** The entry a level wider than `level` holds for a role by its own name, which a group's key at `level` would beat. */
function namedWider(settings: RouteSettingsView, role: RoleSpec, level: JobLevel): RouteEntry | undefined {
	const layers = routeLayersOf(settings, { includeDefault: false }).filter(
		({ scope }) => ROUTE_SCOPES.indexOf(scope) >= ROUTE_SCOPES.indexOf(level),
	);
	for (const { entry, origin } of entriesFor(routeKeys(role), layers))
		if (entry.off || entry.to.length > 0) return origin.key === role.id && origin.scope !== level ? entry : undefined;
	return undefined;
}

/**
 * What to write beside a suggested route for the group `key`, so that it fills in only for the jobs nobody named: each
 * job a wider level names, with the entry it has there and the hosts it has here.
 */
export function namedUnder(
	settings: RouteSettingsView,
	rows: ReadonlyArray<RouteRow>,
	key: string,
	level: JobLevel,
): RouteTableRaw {
	return Object.fromEntries(
		rows.flatMap(({ role: id, wants }) => {
			const role = roleOf(id, wants);
			const entry = id !== key && routeKeys(role).includes(key) ? namedWider(settings, role, level) : undefined;
			return entry === undefined
				? []
				: [[id, formatRouteEntry({ ...entry, hosts: hostsAt(settings, level, id) })] as const];
		}),
	);
}

type OffRow = { readonly status: string; readonly origin: { readonly key: string } | null } | undefined;
const offByName = (id: string, row: OffRow): boolean => row?.status === "off" && row.origin?.key === id;

/**
 * Members turned off under their own name. A model for their group leaves them off, unless the job is picked by itself
 * or the whole group is off, which is then what the pick turns on.
 */
export function membersLeftOff<Job extends { readonly id: string }>(
	jobs: ReadonlyArray<{ readonly id: string; readonly members: ReadonlyArray<Job> }>,
	rowOf: (job: Job) => OffRow,
): Job[] {
	const off = (job: Job): boolean => offByName(job.id, rowOf(job));
	return jobs.flatMap(({ members }) =>
		members.every(off) ? [] : members.filter((member) => off(member) && !jobs.some(({ id }) => id === member.id)),
	);
}

interface JobSavePlan {
	/** One patch for the chosen level, written whole or not at all. */
	readonly routes: RouteTableRaw;
	/** What the save does to the session's own pins for the same jobs, empty when the session is the level. */
	readonly session: RouteTableRaw;
	/** Pins already at the level that the save replaces. */
	readonly replaced: number;
}

/**
 * What a save of `target` for `jobs` writes at `level`. A group writes its key and drops its members' own pins there.
 * A member the level's Setup names is written instead of dropped, because inside one level the Setup's own entry for a
 * member beats the group key and the group would not move. A save for the folder or everywhere also ends this session's
 * pins for the same jobs, as every other wider save does, so the choice is in effect. Only the model changes: a job's
 * hosts stay, and a member that is off stays off.
 */
export function planJobSave(
	settings: RouteSettingsView,
	jobs: ReadonlyArray<JobRow>,
	target: string,
	level: JobLevel,
): JobSavePlan {
	const layers = routeLayersOf(settings, { includeDefault: false });
	const own = (scope: RouteScope, key: string): RouteEntry | undefined =>
		layers.find((layer) => layer.scope === scope && Object.hasOwn(layer.table.routes, key))?.table.routes[key];
	/** The job's own pin of a model, or of off; an entry that only places it on hosts is none. */
	const pin = (scope: RouteScope, key: string): RouteEntry | undefined => {
		const entry = own(scope, key);
		return entry !== undefined && (entry.off || entry.to.length > 0) ? entry : undefined;
	};
	/** The Setup's entry for a job at the level, which its own pin there hides. */
	const inSetup = (key: string): RouteEntry | undefined => {
		const setup = layers.find((layer) => layer.scope === level)?.set?.table.routes;
		return setup !== undefined && Object.hasOwn(setup, key) ? setup[key] : undefined;
	};
	const hostValue = (hosts: ReadonlyArray<string>): string | string[] =>
		hosts.length === 1 ? (hosts[0] as string) : [...hosts];
	const withoutModel = ({ hosts }: RouteEntry): RouteEntryValue | null =>
		hosts.length > 0 ? { host: hostValue(hosts) } : null;
	const withModel = (key: string): RouteEntryValue => {
		const hosts = hostsAt(settings, level, key);
		return hosts.length > 0 && target !== "off" ? { to: target, host: hostValue(hosts) } : target;
	};
	const leftOff = new Set(membersLeftOff(jobs, ({ row }) => row).map(({ id }) => id));
	const routes: RouteTableRaw = {};
	const touched = new Set<string>();
	const covered = new Set<string>();
	for (const job of jobs) {
		for (const member of job.members) {
			if (job.id !== "small") covered.add(member.id);
			if (leftOff.has(member.id)) {
				// The group's key at this level would beat an off that a wider level holds.
				if (job.id !== "small" && namedWider(settings, roleOf(member.id, member.row.wants), level)?.off)
					routes[member.id] = "off";
				continue;
			}
			touched.add(member.id);
			const pinned = pin(level, member.id);
			if (job.id === "small" || inSetup(member.id) !== undefined) routes[member.id] = withModel(member.id);
			else if (pinned !== undefined) routes[member.id] = withoutModel(pinned);
		}
	}
	for (const { id } of jobs) {
		if (id === "small" || covered.has(id)) continue;
		touched.add(id);
		routes[id] = withModel(id);
	}
	const keys = [...touched];
	return {
		routes,
		session:
			level === "session"
				? {}
				: Object.fromEntries(
						keys.flatMap((key) => {
							const pinned = pin("session", key);
							return pinned === undefined ? [] : [[key, withoutModel(pinned)] as const];
						}),
					),
		replaced: keys.filter((key) => pin(level, key) !== undefined).length,
	};
}

/** The jobs of a finished save that another entry still decides, as one clause, or null when all of them moved. */
export function jobSaveShadow(
	table: JobTable,
	saved: ReadonlyArray<JobRow>,
	target: { readonly connection: string; readonly model: string },
): string | null {
	const losing = (row: RouteRow): boolean =>
		row.origin !== null && (row.target?.connection !== target.connection || row.target?.model !== target.model);
	const now = new Map(table.rows.map((row) => [row.role, row]));
	// Jobs left on different models are named apart, so no job is said to run on another one's model.
	const left = new Map<string, string[]>();
	const leftOff = membersLeftOff(saved, ({ row }) => row);
	for (const job of saved) {
		const leaves = job.members.length > 0 ? job.members.filter((member) => !leftOff.includes(member)) : [job];
		// A hidden agent leaves the table with its last pin, and then runs with its group.
		const lost = leaves.flatMap((leaf) => {
			const row = now.get(leaf.id);
			return row !== undefined && losing(row) ? [{ leaf, row }] : [];
		});
		const wordsOf = (row: RouteRow): string =>
			`${row.target === null ? row.targetText : `on ${formatRouteTarget({ ...row.target, thinkingLevel: null })}`}, ${jobOriginWords(row)}`;
		const whole = lost.length === leaves.length && new Set(lost.map(({ row }) => wordsOf(row))).size === 1;
		for (const { leaf, row } of whole ? lost.slice(0, 1) : lost)
			left.set(wordsOf(row), [...(left.get(wordsOf(row)) ?? []), whole ? job.label : leaf.label]);
	}
	if (left.size === 0) return null;
	return [...left]
		.map(([words, labels]) => {
			const more = labels.length > 3 ? ` and ${labels.length - 3} more` : "";
			return `${labels.slice(0, 3).join(", ")}${more} still ${words}`;
		})
		.join("; ");
}

/** A job as it crosses to another process: its words are already said, and `rows` holds what its `role` resolved to. */
interface JobView {
	readonly id: string;
	readonly label: string;
	/** The entry of `rows` the job shows. */
	readonly role: string;
	/** A group's own resolution, which no entry of `rows` is. */
	readonly row?: RouteRow;
	readonly pins: string | null;
	readonly origin: string;
	readonly differ: string | null;
	/** Route keys pinned at each level the list can write to. */
	readonly pinned: Readonly<Partial<Record<JobLevel, string[]>>>;
	readonly members: JobView[];
}

export function buildJobSnapshot(settings: RouteSettingsView, options: BuildRouteRowsOptions = {}) {
	const table = buildJobTable(settings, options);
	const layers = routeLayersOf(settings, { includeDefault: false });
	const view = (job: JobRow): JobView => {
		const pinned = JOB_LEVELS.flatMap(({ scope }) => {
			const keys = jobPinsAt(settings, job, scope).map(([key]) => key);
			return keys.length > 0 ? [[scope, keys] as const] : [];
		});
		return {
			id: job.id,
			label: job.label,
			role: job.row.role,
			...(table.rows.some((row) => row.role === job.row.role) ? {} : { row: job.row }),
			pins: job.pins,
			origin: jobOriginWords(job.row),
			differ: job.differ,
			pinned: Object.fromEntries(pinned),
			members: job.members.map(view),
		};
	};
	return {
		...buildRouteTableSnapshot(settings, options),
		summary: table.summary.join(" · "),
		sections: JOB_SECTIONS.map(({ id, label }) => ({
			label,
			jobs: table.jobs.filter((job) => job.section === id).map(view),
		})),
		levels: JOB_LEVELS.map(({ scope, label }) => ({
			scope,
			label,
			words: levelWords(scope),
			setup: layers.find((layer) => layer.scope === scope)?.set?.name ?? null,
		})),
	};
}

/** Every job and group member the ids name, or a throw that names the first unknown one. */
function jobsById(table: JobTable, ids: ReadonlyArray<string>): JobRow[] {
	const all = table.jobs.flatMap((job) => [job, ...job.members]);
	return ids.map((id) => {
		const job = all.find((item) => item.id === id);
		if (job === undefined) throw new Error(`no job is called ${id}`);
		return job;
	});
}

const jobNames = (jobs: ReadonlyArray<JobRow>): string => jobs.map((job) => job.label).join(", ");

/** What a save wrote: "Memory, Compaction: litellm/x for this folder", "replaced 2 pins", "still off: architect", "turned on: oracle". */
export function jobSavedWords(
	jobs: ReadonlyArray<JobRow>,
	entry: string,
	scope: RouteScope,
	replaced: number,
): string[] {
	const leftOff = membersLeftOff(jobs, ({ row }) => row);
	const turnedOn = jobs.flatMap(({ members }) =>
		members.filter(
			(member) =>
				entry !== "off" &&
				offByName(member.id, member.row) &&
				!leftOff.includes(member) &&
				!jobs.some(({ id }) => id === member.id),
		),
	);
	return [
		`${jobNames(jobs)}: ${entry} ${levelWords(scope)}`,
		...(replaced > 0 ? [`replaced ${countNoun(replaced, "pin")}`] : []),
		...(leftOff.length > 0 ? [`still off: ${jobNames(leftOff)}`] : []),
		...(turnedOn.length > 0 ? [`turned on: ${jobNames(turnedOn)}`] : []),
	];
}

/** Drop the pins of `jobs` at one level in one write, and say which. */
export function clearJobs(
	settings: RouteSettingsView,
	jobs: ReadonlyArray<JobRow>,
	scope: WritableRouteScope,
	options: SetRouteOptions = {},
): string {
	const pinned = [...new Set(jobs.flatMap((job) => jobPinsAt(settings, job, scope).map(([key]) => key)))];
	if (pinned.length === 0) throw new Error(`nothing pins ${jobNames(jobs)} ${levelWords(scope)}`);
	setRoutes(scope, Object.fromEntries(pinned.map((key) => [key, null])), options);
	return `${jobNames(jobs)}: cleared ${pinned.join(", ")} ${levelWords(scope)}`;
}

type ReadJobs = () => { readonly settings: RouteSettingsView; readonly table: JobTable };
interface JobsWrite {
	readonly jobs: ReadonlyArray<string>;
	readonly entry: string | null;
	readonly scope: JobLevel;
}

/**
 * What a client's routes write does, over ACP and in the web server: one model for several jobs, or one route key,
 * where a write outside the session also drops the session's pin of it. Null when there is no job outcome to say.
 */
export function writeRoutes(
	read: ReadJobs,
	request: JobsWrite | { readonly role: string; readonly entry: RouteWriteValue; readonly scope: WritableRouteScope },
	options: SetRouteOptions = {},
): { readonly text: string; readonly shadowed: boolean } | null {
	if ("jobs" in request) {
		const { facts, shadowed } = saveJobs(read, request, options);
		return { text: facts.join(" · "), shadowed };
	}
	setRoute(request.scope, request.role, request.entry, options);
	if (request.scope !== "session") {
		try {
			setRoute("session", request.role, null);
		} catch {
			// Outside a running session there is no session writer and no session pin.
		}
	}
	return null;
}

/**
 * Give `jobs` a model at one level, or with null drop their pins there, in one write, and say what landed in facts a
 * surface joins with its own separator. The table is read again after the write: `shadowed` means a narrower level still
 * decides some jobs, and the first fact says which.
 */
export function saveJobs(
	read: ReadJobs,
	{ jobs: ids, entry, scope }: JobsWrite,
	options: SetRouteOptions = {},
): { readonly facts: ReadonlyArray<string>; readonly shadowed: boolean } {
	const { settings, table } = read();
	const jobs = jobsById(table, ids);
	if (entry === null) return { facts: [clearJobs(settings, jobs, scope, options)], shadowed: false };
	const plan = planJobSave(settings, jobs, entry, scope);
	setRoutes(scope, plan.routes, options);
	if (Object.keys(plan.session).length > 0) setRoutes("session", plan.session, options);
	const saved = jobSavedWords(jobs, entry, scope, plan.replaced);
	const target = parseRouteTarget(entry);
	const shadow =
		target !== null && target.model !== null
			? jobSaveShadow(read().table, jobs, { connection: target.connection, model: target.model })
			: null;
	const facts = shadow === null ? saved : [shadow, `saved ${saved[0]}`, ...saved.slice(1)];
	return { facts, shadowed: shadow !== null };
}
