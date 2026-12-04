// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * A resolved dispatch plan in the words an operator decides on.
 *
 * The plan reaches the permission card as the sealed text the safety layer
 * approved: one `key=value` line per field, digests and all. That text is the
 * exact thing an approval covers, so it stays reachable behind the inspect key,
 * but a council card that led with `task_sha256=…` and `roster=<string 7 bytes>`
 * asked the operator to decide by reading an audit record. This reads the same
 * text back into who runs, on what, for which task, against what limit, and
 * what each route is forecast to cost.
 * Anything it cannot read leaves the card showing the plan text as before.
 */

import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, win32 } from "node:path";
import { formatLimit } from "../core/format-time.js";
import { GLYPH } from "../core/glyphs.js";
import { isSameOrDescendant } from "../core/path-containment.js";
import type { ApprovalRequestView } from "../session-control/approval-request-view.js";

export interface PlanMember {
	/** The council label or role the plan gives the worker, when it has one. */
	label: string | null;
	agent: string;
	connection: string | null;
	model: string | null;
	/** Fleet host id when the plan places this worker (`local` or a configured SSH host id). */
	host: string | null;
	/** Configured SSH address beside `host`, when present in the sealed plan. */
	sshHost: string | null;
	task: string | null;
	/** The bounds the plan signs for this worker's run, in the plan's own words; null when it states none. */
	limits: string | null;
	/** The forecast lines the plan prints beside this worker's route, the one it runs on first; empty when it prints none. */
	forecasts: string[];
	/** Where the run writes, in the plan's own words (`none (read-only)`, `workspace`, `roots src`); null when unstated. */
	writes: string | null;
	/** Which setting chose the route (`fleet default`, a fleet profile, a connection named in the call); null when unstated. */
	route: string | null;
}

export interface WinnerConfirmationSummary {
	group: string;
	candidate: number;
	branch: string;
	destination: string | null;
	mergeMode: string | null;
	subject: string | null;
}

export interface PlanSummary {
	topology: string;
	members: PlanMember[];
	/** The one task every member runs, when they share it. */
	sharedTask: string | null;
	/** The session cost line, in words; null when every route is unpriced, as the session limit never holds those. */
	cost: string | null;
	/** The deadline line, in words; null when the plan has none. */
	deadline: string | null;
	/** Present when this plan is a `dispatch apply_winner` confirmation rather than starting workers. */
	winnerConfirmation?: WinnerConfirmationSummary;
}

const HEAD = /^dispatch plan: topology=(\S+) tasks=(\d+)/u;
const TASK =
	/^\s+\d+\.(?: role=(\S+))? agent=(\S+)(?: connection=(\S+))?(?: model=(\S+))?.*? task_preview=("(?:[^"\\]|\\.)*")/u;
const COUNCIL = /^\s+council label=(\S+)/u;
const LIMITS = /^\s+limits: (.+)$/u;
const FORECAST = /^\s+forecast: (.+)$/u;
const WRITES = /^\s+writes: (.+)$/u;
const ROUTE = /^\s+route: (.+)$/u;
const COST = /^advisory session cost baseline: (.+)$/u;
const DEADLINE = /^deadline: (.+)$/u;
const WINNER_CONFIRM =
	/^winner confirmation: group=(\S+) candidate=(\d+) branch=(\S+)(?: cwd=\S+)?(?: destination=(\S+) mode=(\S+) subject=("(?:[^"\\]|\\.)*"))?/u;

function preview(quoted: string): string | null {
	try {
		const value = JSON.parse(quoted);
		return typeof value === "string" ? value : null;
	} catch {
		// A preview the plan text did not quote as JSON is not one this reader can trust to show.
		return null;
	}
}

/** The plan's fields, or null when the text is not a plan this reader knows. */
export function readDispatchPlan(text: string): PlanSummary | null {
	const lines = text.split(/\r?\n/u);
	let topology: string | null = null;
	let cost: string | null = null;
	let deadline: string | null = null;
	let winnerConfirmation: WinnerConfirmationSummary | null = null;
	const members: PlanMember[] = [];
	for (const line of lines) {
		const head = HEAD.exec(line);
		if (head) {
			topology = head[1] ?? null;
			continue;
		}
		const task = TASK.exec(line);
		if (task) {
			const role = task[1];
			const beforePreview = line.slice(0, line.indexOf("task_preview="));
			const host = /(?:^|\s)host=(\S+)/u.exec(beforePreview)?.[1] ?? null;
			const sshHost = /(?:^|\s)sshHost=(\S+)/u.exec(beforePreview)?.[1] ?? null;
			members.push({
				// `task` and `member` are a slot, not a name: the row's index already numbers it and the agent names it.
				label: role === undefined || /^(?:task|member)(?:#|$)/u.test(role) ? null : role,
				agent: task[2] ?? "",
				connection: task[3] ?? null,
				model: task[4] ?? null,
				host,
				sshHost,
				task: preview(task[5] ?? ""),
				limits: null,
				forecasts: [],
				writes: null,
				route: null,
			});
			continue;
		}
		const council = COUNCIL.exec(line);
		const last = members.at(-1);
		if (council && last) {
			last.label = council[1] ?? last.label;
			continue;
		}
		const limits = LIMITS.exec(line);
		if (limits && last) {
			last.limits = limits[1] ?? null;
			continue;
		}
		const writes = WRITES.exec(line);
		if (writes?.[1] && last) {
			last.writes = writes[1];
			continue;
		}
		const route = ROUTE.exec(line);
		if (route?.[1] && last) {
			last.route = route[1];
			continue;
		}
		const forecast = FORECAST.exec(line);
		if (forecast?.[1] && last) {
			last.forecasts.push(forecast[1]);
			continue;
		}
		const costLine = COST.exec(line);
		if (costLine) {
			const value = costLine[1] ?? "";
			cost =
				value === "unavailable"
					? "not estimated"
					: value === "no ceiling"
						? "no session cost limit applies"
						: `counts against this session's ${value} limit`;
			continue;
		}
		const deadlineLine = DEADLINE.exec(line);
		if (deadlineLine) {
			const value = deadlineLine[1] ?? "";
			const ms = /^(\d+)ms whole-plan$/u.exec(value)?.[1];
			deadline = value.startsWith("none")
				? null
				: ms !== undefined
					? `${formatLimit(Number(ms))} for the whole plan`
					: value;
			continue;
		}
		const confirmLine = WINNER_CONFIRM.exec(line);
		if (confirmLine) {
			winnerConfirmation = {
				group: confirmLine[1] ?? "",
				candidate: Number(confirmLine[2] ?? "0"),
				branch: confirmLine[3] ?? "",
				destination: confirmLine[4] ?? null,
				mergeMode: confirmLine[5] ?? null,
				subject: confirmLine[6] !== undefined ? preview(confirmLine[6]) : null,
			};
		}
	}
	if (topology === null) return null;
	if (winnerConfirmation !== null && members.length === 0) {
		return { topology, members: [], sharedTask: null, cost: null, deadline, winnerConfirmation };
	}
	if (members.length === 0 || members.some((member) => member.agent.length === 0)) return null;
	const first = members[0]?.task ?? null;
	const sharedTask = first !== null && members.every((member) => member.task === first) ? first : null;
	// An unpriced route is exempt from the session cost limit, so a plan of only unpriced routes has nothing to count.
	const unpriced = members.every((member) => pricing(member.limits) === "unpriced");
	return { topology, members, sharedTask, cost: unpriced ? null : cost, deadline };
}

/** How many workers approving this card starts: the dispatch plan's task count, or 1 for any other card. */
export function approvedWorkers(view: Pick<ApprovalRequestView, "artifact">): number {
	if (view.artifact?.kind !== "dispatch-plan") return 1;
	return readDispatchPlan(view.artifact.text)?.members.length ?? 1;
}

/** Whether the headline already names the shared task, so the plan section need not repeat it. */
export function headlineNamesTask(summary: PlanSummary): boolean {
	return summary.sharedTask !== null && (summary.topology === "council" || summary.topology === "compete");
}

/** The route one task runs on, `connection · model [· host <id>]`, or empty when the plan names none. */
export function planRoute(member: PlanMember): string {
	const remoteHost =
		member.host !== null && member.host !== "local"
			? `host ${member.host}${member.sshHost !== null && member.sshHost !== member.host ? ` (${member.sshHost})` : ""}`
			: null;
	return [member.connection, member.model, remoteHost]
		.filter((part): part is string => part !== null)
		.join(` ${GLYPH.sep} `);
}

/** Where one task may write, read from its `writes:` line (`writeModeLine`). */
type WriteBoundary = "read-only" | "workspace" | "outside" | "unstated";

/** A path with its symlinks resolved through its nearest existing ancestor, so a root not yet created still resolves. */
function realPath(path: string, memo?: Map<string, string>): string {
	const hit = memo?.get(path);
	if (hit !== undefined) return hit;
	let resolved: string;
	try {
		resolved = realpathSync(path);
	} catch {
		const parent = dirname(path);
		resolved = parent === path ? path : join(realPath(parent, memo), basename(path));
	}
	memo?.set(path, resolved);
	return resolved;
}

/** Whether one stated write root lands in the workspace once `~`, `..` and symlinks are resolved. */
function rootInside(root: string, workspace: string, workspaceReal: string, memo: Map<string, string>): boolean {
	// A drive or UNC root another platform's plan states never resolves under this workspace.
	if (win32.isAbsolute(root) && !isAbsolute(root)) return false;
	const expanded = root === "~" ? homedir() : root.startsWith("~/") ? join(homedir(), root.slice(2)) : root;
	return isSameOrDescendant(realPath(resolve(workspace, expanded), memo), workspaceReal);
}

function writeBoundary(
	writes: string | null,
	workspace: string,
	workspaceReal: string,
	memo: Map<string, string>,
): WriteBoundary {
	if (writes === null) return "unstated";
	if (writes.startsWith("none")) return "read-only";
	const roots = /^(?:roots |own worktree, merges back only )(.+)$/u.exec(writes)?.[1];
	return roots?.split(", ").some((root) => !rootInside(root.trim(), workspace, workspaceReal, memo)) === true
		? "outside"
		: "workspace";
}

const BOUNDARY_WORDS: Readonly<Record<WriteBoundary, string>> = {
	"read-only": "read-only",
	workspace: "writes in the workspace",
	outside: "writes outside the workspace",
	unstated: "write boundary not stated",
};

/** Whether one task's limits line prices its route: `cost …` is priced, `unpriced route: …` is not. */
function pricing(limits: string | null): "priced" | "unpriced" | "unknown" {
	if (limits === null) return "unknown";
	if (limits.startsWith("unpriced route")) return "unpriced";
	return limits.startsWith("cost ") ? "priced" : "unknown";
}

/** What a dispatch approval grants, built from every task and never from the first alone. */
export interface PlanScope {
	/** `read-only · unpriced route · copilot · gpt-6-luna`, `writes in the workspace · mixed pricing · 2 routes`. */
	text: string;
	/** A task writes outside the workspace, which the card states in the error role. */
	outside: boolean;
	/** Tasks run on different routes, so each plan row carries its own. */
	routesDiffer: boolean;
}

/** `workspace` is the session's working directory, which relative roots resolve against. */
export function planScope(summary: PlanSummary, workspace: string): PlanScope {
	const memo = new Map<string, string>();
	const workspaceReal = realPath(resolve(workspace), memo);
	const boundaries = new Set(
		summary.members.map((member) => writeBoundary(member.writes, workspace, workspaceReal, memo)),
	);
	const boundary: WriteBoundary = boundaries.has("outside")
		? "outside"
		: boundaries.has("workspace")
			? "workspace"
			: boundaries.has("unstated")
				? "unstated"
				: "read-only";
	const prices = new Set(summary.members.map((member) => pricing(member.limits)));
	const price =
		prices.size > 1
			? "mixed pricing"
			: prices.has("priced")
				? "priced"
				: prices.has("unpriced")
					? "unpriced route"
					: null;
	const routes = [...new Set(summary.members.map(planRoute).filter((route) => route.length > 0))];
	const route = routes.length === 0 ? null : routes.length === 1 ? (routes[0] ?? null) : `${routes.length} routes`;
	return {
		text: [BOUNDARY_WORDS[boundary], price, route].filter((part): part is string => part !== null).join(` ${GLYPH.sep} `),
		outside: boundary === "outside",
		routesDiffer: routes.length > 1,
	};
}

/**
 * One task's limits line as card units (`10m per response · 30m per run · about 18 tool calls`), read from the
 * durations the plan wrote through `formatLimit`.
 */
function limitUnits(limits: string): string[] {
	const units: string[] = [];
	const cost = /^cost (\S+) per model call/u.exec(limits)?.[1];
	if (cost !== undefined) units.push(`${cost} per model call`);
	const response = /each response stops at (\S+), and /u.exec(limits)?.[1];
	if (response !== undefined) units.push(`${response} per response`);
	const wall =
		/the run stops at its (\S+) wall clock/u.exec(limits)?.[1] ?? /stops the run within ([^\s;]+)/u.exec(limits)?.[1];
	if (wall !== undefined) units.push(`${wall} per run`);
	const planned = /planned for about (\d+) tool calls/u.exec(limits)?.[1];
	const stop = /stops it at (\d+)(?: tool calls)?\b/u.exec(limits)?.[1];
	if (planned !== undefined && stop !== undefined) units.push(`estimate ${planned} calls, hard stop ${stop}`);
	else if (planned !== undefined) units.push(`about ${planned} tool calls`);
	else if (stop !== undefined) units.push(`${stop} tool calls`);
	else if (/cannot count/u.test(limits)) units.push("tool calls not counted");
	return units;
}

/** Quoted previews are the task's own words and keep their bytes; only the fields before them are read for units. */
const QUOTED_PREVIEW = / (?:task|briefing)_preview=/u;

/**
 * The sealed plan text for the every-field view, its deadline fields in configured units: the plan states them in
 * milliseconds (`deadlineMs=none`, `timeout_ms=120000`), which no card row shows. Its limits lines already carry
 * `formatLimit` durations, and every other field keeps its sealed words.
 */
export function planDetailText(text: string): string {
	return text
		.split(/(\r?\n)/u)
		.map((line) => {
			const cut = QUOTED_PREVIEW.exec(line)?.index ?? line.length;
			const fields = line
				.slice(0, cut)
				.replace(
					/^deadline: (\d+)ms whole-plan$/u,
					(_match, ms: string) => `deadline: ${formatLimit(Number(ms))} whole-plan`,
				)
				.replace(/\bdeadlineMs=none\b/gu, "no deadline")
				.replace(/\bdeadlineMs=(\d+)\b/gu, (_match, ms: string) => `deadline ${formatLimit(Number(ms))}`)
				.replace(/\btimeout_ms=(\d+)$/u, (_match, ms: string) => `timeout ${formatLimit(Number(ms))}`);
			return `${fields}${line.slice(cut)}`;
		})
		.join("");
}

/**
 * Why the plan's workers run where they do. A session's `/model` never routes a worker, so a card that showed another
 * model than the session's without saying so read as a silent switch (F17).
 */
function routeWords(route: string): string {
	return route === "connection named in the call"
		? route
		: `${route}; workers follow fleet routing, not the session's /model (set it in /settings)`;
}

/** The plan's route row: one value when every task shares it, else one per task in plan order. */
export function planRouteSources(summary: PlanSummary): { shared: string | null; perTask: Array<string | null> } {
	const perTask = summary.members.map((member) => (member.route === null ? null : routeWords(member.route)));
	const first = perTask[0] ?? null;
	return { shared: first !== null && perTask.every((value) => value === first) ? first : null, perTask };
}

/** The plan's limits row: one value when every task shares it, else one per task in plan order. */
export function planLimits(summary: PlanSummary): { shared: string | null; perTask: Array<string | null> } {
	const perTask = summary.members.map((member) =>
		member.limits === null ? null : limitUnits(member.limits).join(` ${GLYPH.sep} `) || null,
	);
	const first = perTask[0] ?? null;
	return { shared: first !== null && perTask.every((value) => value === first) ? first : null, perTask };
}

/** Label and value pairs for the card's plan section, member by member. */
export function planFacts(summary: PlanSummary): Array<{ label: string; value: string }> {
	const route = planRoute;
	// Bounds every worker shares are stated once under the members; differing ones follow their worker.
	const firstLimits = summary.members[0]?.limits ?? null;
	const sharedLimits =
		firstLimits !== null && summary.members.every((member) => member.limits === firstLimits) ? firstLimits : null;
	return [
		...(summary.sharedTask !== null && !headlineNamesTask(summary) ? [{ label: "task", value: summary.sharedTask }] : []),
		...summary.members.flatMap((member, index) => [
			{
				label: member.label ?? `#${index + 1}`,
				value: [
					`${member.agent}${route(member).length > 0 ? ` on ${route(member)}` : ""}`,
					...(summary.sharedTask === null && member.task !== null ? [member.task] : []),
				].join(": "),
			},
			...(sharedLimits === null && member.limits !== null ? [{ label: "limits", value: member.limits }] : []),
			// Each route's forecast stays beside the worker it was made for, as the plan prints it.
			...member.forecasts.map((value) => ({ label: "forecast", value })),
		]),
		...(sharedLimits !== null ? [{ label: "limits", value: sharedLimits }] : []),
		...(summary.cost !== null ? [{ label: "cost", value: summary.cost }] : []),
		...(summary.deadline !== null ? [{ label: "deadline", value: summary.deadline }] : []),
	];
}
