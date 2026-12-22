// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Who does what: the jobs PanCode gives to a model, in plain names and in the groups a person thinks in.
 *
 * Every surface that shows routes by job reads its names, its grouping and the plan of a save from here. The route keys
 * and the resolver stay in `routes.ts`; this module only arranges what `route-rows.ts` resolved.
 */

import { type RouteSettingsView, type RouteTableRaw, routeLayersOf } from "./route-layers.js";
import { type BuildRouteRowsOptions, buildRouteRow, buildRouteRows, type RouteRow } from "./route-rows.js";
import { agentRole, formatRouteTarget, MAIN_ROLE, type RoleSpec, type RouteScope, SIDE_ROLES } from "./routes.js";

export type JobSection = "talk" | "agents" | "background";

export const JOB_SECTIONS: ReadonlyArray<{ readonly id: JobSection; readonly label: string }> = [
	{ id: "talk", label: "You talk to" },
	{ id: "agents", label: "Your agents" },
	{ id: "background", label: "Behind the scenes" },
];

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
	/** Side roles that are the group's members; no route key covers exactly these, so a save names each. */
	readonly roles?: ReadonlyArray<string>;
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
	{
		id: "small",
		label: "Small jobs",
		section: "background",
		roles: ["triage", "title", "suggest", "decide", "comms"],
	},
];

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
	/** Members that run on another model than the group shows. */
	readonly differ: number;
}

export interface JobTable {
	readonly jobs: ReadonlyArray<JobRow>;
	readonly covered: number;
	readonly off: number;
	readonly unrouted: number;
	readonly models: number;
	readonly rows: ReadonlyArray<RouteRow>;
}

/** The roles a job stands for when a model is checked against it. */
export function jobRoles(job: JobRow): RoleSpec[] {
	if (job.id === "small") return job.members.flatMap(jobRoles);
	if (job.id === "main") return [MAIN_ROLE];
	return [SIDE_ROLES.find((spec) => spec.id === job.id) ?? agentRole(job.id, job.row.wants)];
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
	const leaf = (row: RouteRow, label: string, section: JobSection): JobRow => ({
		id: row.role,
		label,
		section,
		row,
		members: [],
		differ: 0,
	});
	const jobs = JOB_SPECS.flatMap((spec): JobRow[] => {
		if (spec.agents === undefined && spec.roles === undefined) {
			const row = rows.find((item) => item.role === spec.id);
			return row === undefined ? [] : [leaf(row, spec.label, spec.section)];
		}
		const members = rows
			.filter((row) =>
				spec.agents !== undefined
					? row.group === "agents" && row.wants === spec.agents && row.role !== spec.id
					: spec.roles?.includes(row.role) === true,
			)
			.map((row) => leaf(row, SMALL_JOB_LABELS[row.role] ?? row.role, spec.section));
		const own = spec.agents === undefined ? null : buildRouteRow(settings, agentRole(spec.id, spec.agents), options);
		const row = commonRow(own, members);
		const differ = members.filter((member) => member.row.targetText !== row.targetText).length;
		return [{ id: spec.id, label: spec.label, section: spec.section, row, members, differ }];
	});
	const routed = rows.filter((row) => row.status === "routed" && row.target !== null);
	return {
		jobs,
		rows,
		covered: routed.length,
		off: rows.filter((row) => row.status === "off").length,
		unrouted: rows.filter((row) => row.status === "unrouted").length,
		models: new Set(routed.map((row) => row.target?.model ?? row.target?.connection)).size,
	};
}

/** "for this session", "for this folder" or "everywhere". */
export const levelWords = (scope: RouteScope): string =>
	scope === "user" ? SCOPE_WORDS.user : `for ${SCOPE_WORDS[scope]}`;

const PIN_LEVELS = ["session", "project.local"] as const;
export type PinLevel = (typeof PIN_LEVELS)[number];

const pinLevelOf = ({ origin }: RouteRow): PinLevel | null =>
	PIN_LEVELS.find((scope) => origin?.scope === scope && origin.set === undefined) ?? null;

/** The level that pins most jobs, which a list says once instead of on every row; null when no level does. */
export function commonPinLevel(rows: ReadonlyArray<RouteRow>): PinLevel | null {
	const decided = rows.filter((row) => row.origin !== null);
	return (
		PIN_LEVELS.find((level) => decided.filter((row) => pinLevelOf(row) === level).length * 2 > decided.length) ?? null
	);
}

/**
 * "pinned for this session", or how many of a group are; null when neither the session nor the folder pins it. With a
 * `common` level, the jobs pinned there go unsaid and the others say where their model comes from.
 */
export function jobPinWords(job: JobRow, common: PinLevel | null = null): string | null {
	const rows = job.members.length > 0 ? job.members.map((member) => member.row) : [job.row];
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

/** A refusal without the connection or model it opens on, for a line that already names both. */
export const shortRefusal = (refusal: string): string =>
	refusal.replace(/^(?:connection|model) \S+ (?:\([^)]*\) )?/u, "");

/** Where a row's model comes from, in words. */
export function jobOriginWords(row: Pick<RouteRow, "origin">): string {
	if (row.origin === null) return "no level names a model";
	const { scope, set } = row.origin;
	if (scope === "default") return SCOPE_WORDS.default;
	const where = levelWords(scope);
	return set !== undefined ? `from Setup ${set}, chosen ${where}` : `set ${where}`;
}

export interface JobSavePlan {
	/** One patch for the chosen level, written whole or not at all. */
	readonly routes: RouteTableRaw;
	/** The session's own pins the save takes over from, empty when the session is the level. */
	readonly sessionClears: RouteTableRaw;
	/** Pins already at the level that the save replaces. */
	readonly replaced: number;
}

/**
 * What a save of `target` for `jobs` writes at `level`. A group writes its key and drops its members' own pins there.
 * A member the level's Setup names is written instead of dropped, because inside one level the Setup's own entry for a
 * member beats the group key and the group would not move. A save for the folder or everywhere also ends this session's
 * pins for the same jobs, as every other wider save does, so the choice is in effect.
 */
export function planJobSave(
	settings: RouteSettingsView,
	jobs: ReadonlyArray<JobRow>,
	target: string,
	level: JobLevel,
): JobSavePlan {
	const layers = routeLayersOf(settings, { includeDefault: false });
	const own = (scope: RouteScope, key: string): boolean =>
		layers.some((layer) => layer.scope === scope && Object.hasOwn(layer.table.routes, key));
	const setNames = (key: string): boolean =>
		layers.some(
			(layer) => layer.scope === level && layer.set !== undefined && Object.hasOwn(layer.set.table.routes, key),
		);
	const routes: RouteTableRaw = {};
	const touched = new Set<string>();
	const covered = new Set<string>();
	for (const job of jobs) {
		for (const member of job.members) {
			touched.add(member.id);
			if (job.id !== "small") covered.add(member.id);
			if (job.id === "small" || setNames(member.id)) routes[member.id] = target;
			else if (own(level, member.id)) routes[member.id] = null;
		}
	}
	for (const { id } of jobs) {
		if (id === "small" || covered.has(id)) continue;
		touched.add(id);
		routes[id] = target;
	}
	const keys = [...touched];
	return {
		routes,
		sessionClears:
			level === "session" ? {} : Object.fromEntries(keys.filter((key) => own("session", key)).map((key) => [key, null])),
		replaced: keys.filter((key) => own(level, key)).length,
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
	for (const job of saved) {
		const leaves = job.members.length > 0 ? job.members : [job];
		const lost = leaves.map((leaf) => ({ leaf, row: now.get(leaf.id) ?? leaf.row })).filter(({ row }) => losing(row));
		const wordsOf = (row: RouteRow): string =>
			`${row.target === null ? row.targetText : formatRouteTarget({ ...row.target, thinkingLevel: null })}, ${jobOriginWords(row)}`;
		const whole = lost.length === leaves.length && new Set(lost.map(({ row }) => wordsOf(row))).size === 1;
		for (const { leaf, row } of whole ? lost.slice(0, 1) : lost)
			left.set(wordsOf(row), [...(left.get(wordsOf(row)) ?? []), whole ? job.label : leaf.label]);
	}
	if (left.size === 0) return null;
	return [...left]
		.map(([words, labels]) => {
			const more = labels.length > 3 ? ` and ${labels.length - 3} more` : "";
			return `${labels.slice(0, 3).join(", ")}${more} still on ${words}`;
		})
		.join("; ");
}
