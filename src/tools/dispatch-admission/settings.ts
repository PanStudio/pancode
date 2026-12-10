// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { isRecord } from "../../core/type-guards.js";
import type { DispatchRequest, DispatchSelectRule } from "../../domains/dispatch/contract.js";
import { COUNCIL_MAX_MEMBERS, COUNCIL_MIN_MEMBERS } from "../../domains/dispatch/gate-role-prompts.js";
import { overlappingWriteRootsWarning } from "../../domains/dispatch/writer-set.js";
import { parseDispatchHostArg, parseDispatchRouteArg, parseJsonStringArg, stringArg } from "../dispatch-arguments.js";
import type { DependencyPlanAdmission } from "../dispatch-dependency-plan.js";
import type {
	DispatchCompeteSettings,
	DispatchCouncilSettings,
	DispatchReviewSettings,
	DispatchToolDeps,
} from "../dispatch-types.js";
import { resolveVerifyCall } from "../verify/resolve.js";

const REVIEW_MAX_CYCLES_DEFAULT = 2;
const REVIEW_MAX_CYCLES_LIMIT = 4;
export const REVIEW_SINGLE_TASK_MESSAGE =
	"dispatch: review supports exactly one task; run the fan-out without review, then dispatch one integration task with review to gate the combined result";
export const COMPETE_SINGLE_TASK_MESSAGE = "dispatch: compete requires exactly one task";
export const COMPETE_NO_REVIEW_MESSAGE = "dispatch: compete has its own judge and cannot combine with review";
export const COMPETE_SELECT_ONLY_MESSAGE =
	"dispatch: select is supported only for compete or parallel worktree dispatch";
const COMPETE_MIN_CANDIDATES = 2;
export const COMPETE_MAX_CANDIDATES = 4;
const COMPETE_MIN_TEAM = 1;
export const COMPETE_MAX_TEAM = 4;
const COMPETE_MAX_TOTAL_WORKERS = 8;
const COUNCIL_LABEL = /^[a-z][a-z0-9_-]{0,31}$/u;

export function councilSettingsFromArgs(
	args: Record<string, unknown>,
	deps: DispatchToolDeps,
): { ok: true; council: DispatchCouncilSettings } | { ok: false; message: string } {
	const rosterName = stringArg(args, "roster");
	const hasMembers = Object.hasOwn(args, "members");
	if ((rosterName === undefined) === !hasMembers) {
		return { ok: false, message: "dispatch: council requires exactly one of roster or members" };
	}
	let members: DispatchCouncilSettings["members"];
	if (rosterName !== undefined) {
		const roster = deps.getWorkerRosters?.()[rosterName];
		if (roster === undefined) return { ok: false, message: `council_roster_unknown: ${rosterName}` };
		members = roster.members.map((member) => ({
			label: member.label,
			...(member.route !== undefined ? { route: Array.isArray(member.route) ? [...member.route] : member.route } : {}),
			...(member.color !== undefined ? { color: member.color } : {}),
			...(member.agent !== undefined ? { agent: member.agent } : {}),
		}));
	} else {
		if (!Array.isArray(args.members)) {
			return {
				ok: false,
				message: `council_member_invalid: members must be an array of ${COUNCIL_MIN_MEMBERS} to ${COUNCIL_MAX_MEMBERS} seat objects`,
			};
		}
		members = [];
		for (const [index, raw] of args.members.entries()) {
			if (!isRecord(raw)) {
				return { ok: false, message: `council_member_invalid: members[${index}] must be an object` };
			}
			const agent = stringArg(raw, "agent");
			const parsedRoute = parseDispatchRouteArg(raw.route);
			if (!parsedRoute.ok) {
				return { ok: false, message: `council_member_invalid: members[${index}]: ${parsedRoute.message}` };
			}
			const route = parsedRoute.value;
			const rawLabel = stringArg(raw, "label");
			const label = rawLabel ?? (agent !== undefined && COUNCIL_LABEL.test(agent) ? agent : undefined);
			if (label === undefined || !COUNCIL_LABEL.test(label)) {
				return {
					ok: false,
					message: `council_member_invalid: members[${index}] needs a label matching ${COUNCIL_LABEL.source}`,
				};
			}
			if (route === undefined && agent === undefined) {
				return {
					ok: false,
					message: `council_member_invalid: members[${index}] needs route or agent`,
				};
			}
			members.push({
				label,
				...(route !== undefined ? { route } : {}),
				...(agent ? { agent } : {}),
			});
		}
	}
	if (members.length < COUNCIL_MIN_MEMBERS || members.length > COUNCIL_MAX_MEMBERS) {
		return {
			ok: false,
			message: `council_members_out_of_range: got ${members.length}, expected ${COUNCIL_MIN_MEMBERS} to ${COUNCIL_MAX_MEMBERS}`,
		};
	}
	const labels = new Set<string>();
	const known = new Set(deps.getAgentSpecs().map((spec) => spec.id));
	for (const member of members) {
		if (labels.has(member.label)) return { ok: false, message: `council_member_label_duplicate: ${member.label}` };
		labels.add(member.label);
		if (member.agent !== undefined && (member.agent === "auto" || (known.size > 0 && !known.has(member.agent)))) {
			return {
				ok: false,
				message: `council_member_agent_unknown: ${member.label}: '${member.agent}' (installed agents: ${[...known].sort().join(", ")})`,
			};
		}
	}
	const synthesis = args.synthesis === undefined ? "none" : args.synthesis;
	if (synthesis !== "none" && synthesis !== "judge" && synthesis !== "vote") {
		return { ok: false, message: "dispatch: synthesis must be none, judge, or vote" };
	}
	if (args.judge !== undefined && synthesis !== "judge") {
		return { ok: false, message: "council_synthesis_requires_judge_settings" };
	}
	const rounds = args.rounds === undefined ? 1 : args.rounds;
	if (!Number.isInteger(rounds) || Number(rounds) < 1 || Number(rounds) > 3) {
		return { ok: false, message: "dispatch: rounds must be an integer 1..3" };
	}
	const deadline = args.member_deadline_ms;
	if (deadline !== undefined && (typeof deadline !== "number" || !Number.isInteger(deadline) || deadline < 1)) {
		return { ok: false, message: "dispatch: member_deadline_ms must be a positive integer" };
	}
	let judge: DispatchCouncilSettings["judge"];
	if (isRecord(args.judge)) {
		const parsedRoute = parseDispatchRouteArg(args.judge.route);
		if (!parsedRoute.ok) return { ok: false, message: `dispatch: judge.${parsedRoute.message}` };
		const parsedHost = parseDispatchHostArg(args.judge.host);
		if (!parsedHost.ok) return { ok: false, message: `dispatch: judge.${parsedHost.message}` };
		const agent = stringArg(args.judge, "agent");
		judge = {
			...(agent !== undefined ? { agent } : {}),
			...(parsedRoute.value !== undefined ? { route: parsedRoute.value } : {}),
			...(parsedHost.host !== undefined ? { host: parsedHost.host } : {}),
			...(parsedHost.hosts !== undefined ? { hosts: parsedHost.hosts } : {}),
		};
	}
	return {
		ok: true,
		council: {
			members,
			synthesis,
			rounds: Number(rounds),
			...(deadline !== undefined ? { memberDeadlineMs: deadline } : {}),
			...(judge ? { judge } : {}),
		},
	};
}

export function reviewSettingsFromArgs(
	args: Record<string, unknown>,
): { ok: true; review: DispatchReviewSettings | undefined } | { ok: false; message: string } {
	const raw = args.review;
	if (raw === undefined || raw === false) return { ok: true, review: undefined };
	const record = raw === true ? {} : isRecord(raw) ? raw : null;
	if (record === null) return { ok: false, message: "dispatch: review must be true or an options object" };
	const review: DispatchReviewSettings = { maxCycles: REVIEW_MAX_CYCLES_DEFAULT };
	const reviewer = stringArg(record, "reviewer", "agent");
	if (reviewer) review.reviewer = reviewer;
	if (record.max_cycles !== undefined) {
		const cycles = record.max_cycles;
		if (typeof cycles !== "number" || !Number.isInteger(cycles) || cycles < 1 || cycles > REVIEW_MAX_CYCLES_LIMIT) {
			return { ok: false, message: `dispatch: review.max_cycles must be an integer 1..${REVIEW_MAX_CYCLES_LIMIT}` };
		}
		review.maxCycles = cycles;
	}
	const parsedRoute = parseDispatchRouteArg(record.route);
	if (!parsedRoute.ok) return { ok: false, message: `dispatch: review.${parsedRoute.message}` };
	if (parsedRoute.value !== undefined) review.route = parsedRoute.value;
	const parsedHost = parseDispatchHostArg(record.host);
	if (!parsedHost.ok) return { ok: false, message: `dispatch: review.${parsedHost.message}` };
	if (parsedHost.host !== undefined) review.host = parsedHost.host;
	if (parsedHost.hosts !== undefined) review.hosts = parsedHost.hosts;
	return { ok: true, review };
}

export function competeSelectFromArgs(
	args: Record<string, unknown>,
	cwd: string | undefined,
): { ok: true; select?: DispatchSelectRule } | { ok: false; message: string } {
	const raw = args.select;
	if (raw === undefined) return { ok: true };
	if (cwd === undefined) return { ok: false, message: "dispatch: select requires a workspace cwd" };
	if (!isRecord(raw) || Object.keys(raw).some((key) => key !== "check" && key !== "metric" && key !== "direction")) {
		return { ok: false, message: "dispatch: select must be {check, metric, direction: 'min' | 'max'}" };
	}
	const check = stringArg(raw, "check");
	if (check === undefined || check.length > 256 || check.startsWith("-")) {
		return { ok: false, message: "dispatch: select.check must be a non-empty declared check id" };
	}
	const metric = stringArg(raw, "metric");
	if (metric === undefined || metric.length > 200) {
		return { ok: false, message: "dispatch: select.metric must be a non-empty metric key" };
	}
	const direction = raw.direction;
	if (direction !== "min" && direction !== "max") {
		return { ok: false, message: "dispatch: select.direction must be 'min' or 'max'" };
	}
	const resolution = resolveVerifyCall(cwd, { check });
	if (resolution.kind !== "catalog") {
		return {
			ok: false,
			message:
				resolution.kind === "unresolved"
					? `dispatch: select.check: ${resolution.message}`
					: `dispatch: select.check '${check}' is not a check the project declares`,
		};
	}
	return { ok: true, select: { check, metric, direction, resolved: resolution.check } };
}

export function competeSettingsFromArgs(
	args: Record<string, unknown>,
	cwd?: string,
):
	| { ok: true; compete: DispatchCompeteSettings }
	| {
			ok: false;
			message: string;
	  } {
	let candidates = COMPETE_MIN_CANDIDATES;
	let candidateRoutes: DispatchCompeteSettings["candidateRoutes"];
	const candidatesMessage = `dispatch: candidates must be an integer ${COMPETE_MIN_CANDIDATES}..${COMPETE_MAX_CANDIDATES} or a list of ${COMPETE_MIN_CANDIDATES}..${COMPETE_MAX_CANDIDATES} route strings or {route, host} entries`;
	if (Array.isArray(args.candidates)) {
		if (args.candidates.length < COMPETE_MIN_CANDIDATES || args.candidates.length > COMPETE_MAX_CANDIDATES) {
			return { ok: false, message: candidatesMessage };
		}
		const parsedCandidates: Array<{
			route?: string | ReadonlyArray<string>;
			host?: string;
			hosts?: ReadonlyArray<string>;
		}> = [];
		for (const entry of args.candidates) {
			if (typeof entry === "string") {
				const parsedRoute = parseDispatchRouteArg(entry);
				if (!parsedRoute.ok || parsedRoute.value === undefined) return { ok: false, message: candidatesMessage };
				parsedCandidates.push({ route: parsedRoute.value });
				continue;
			}
			if (!isRecord(entry) || Object.keys(entry).some((key) => key !== "route" && key !== "host")) {
				return { ok: false, message: candidatesMessage };
			}
			const parsedRoute = parseDispatchRouteArg(entry.route);
			if (!parsedRoute.ok) return { ok: false, message: candidatesMessage };
			const parsedHost = parseDispatchHostArg(entry.host);
			if (!parsedHost.ok) return { ok: false, message: candidatesMessage };
			parsedCandidates.push({
				...(parsedRoute.value !== undefined ? { route: parsedRoute.value } : {}),
				...(parsedHost.host !== undefined ? { host: parsedHost.host } : {}),
				...(parsedHost.hosts !== undefined ? { hosts: parsedHost.hosts } : {}),
			});
		}
		candidateRoutes = parsedCandidates;
		candidates = candidateRoutes.length;
	} else if (args.candidates !== undefined) {
		if (
			typeof args.candidates !== "number" ||
			!Number.isInteger(args.candidates) ||
			args.candidates < COMPETE_MIN_CANDIDATES ||
			args.candidates > COMPETE_MAX_CANDIDATES
		) {
			return { ok: false, message: candidatesMessage };
		}
		candidates = args.candidates;
	}
	let team = COMPETE_MIN_TEAM;
	if (args.team !== undefined) {
		if (
			typeof args.team !== "number" ||
			!Number.isInteger(args.team) ||
			args.team < COMPETE_MIN_TEAM ||
			args.team > COMPETE_MAX_TEAM
		) {
			return {
				ok: false,
				message: `dispatch: team must be an integer ${COMPETE_MIN_TEAM}..${COMPETE_MAX_TEAM}`,
			};
		}
		team = args.team;
	}
	if (candidates * team > COMPETE_MAX_TOTAL_WORKERS) {
		return {
			ok: false,
			message: `dispatch: compete candidates * team (${candidates} * ${team} = ${candidates * team}) exceeds the cap of ${COMPETE_MAX_TOTAL_WORKERS}`,
		};
	}
	const selectResult = competeSelectFromArgs(args, cwd);
	if (!selectResult.ok) return selectResult;
	if (team > 1 && selectResult.select === undefined) {
		return {
			ok: false,
			message: "dispatch: compete with team > 1 requires select (a team's standing is its best verified member)",
		};
	}
	if (args.judge !== undefined && !isRecord(args.judge)) {
		return { ok: false, message: "dispatch: judge must be an options object" };
	}
	const routes = candidateRoutes !== undefined ? { candidateRoutes } : {};
	const teamField = team > 1 ? { team } : {};
	const select = selectResult.select !== undefined ? { select: selectResult.select } : {};
	if (!isRecord(args.judge)) return { ok: true, compete: { candidates, ...teamField, ...routes, ...select } };
	const parsedRoute = parseDispatchRouteArg(args.judge.route);
	if (!parsedRoute.ok) return { ok: false, message: `dispatch: judge.${parsedRoute.message}` };
	const parsedHost = parseDispatchHostArg(args.judge.host);
	if (!parsedHost.ok) return { ok: false, message: `dispatch: judge.${parsedHost.message}` };
	const agent = stringArg(args.judge, "agent");
	const judge: NonNullable<DispatchCompeteSettings["judge"]> = {
		...(agent !== undefined ? { agent } : {}),
		...(parsedRoute.value !== undefined ? { route: parsedRoute.value } : {}),
		...(parsedHost.host !== undefined ? { host: parsedHost.host } : {}),
		...(parsedHost.hosts !== undefined ? { hosts: parsedHost.hosts } : {}),
	};
	return { ok: true, compete: { candidates, ...teamField, ...routes, ...select, judge } };
}

/** Dispatch calls already warned about overlapping write roots, so preview and run warn once. */
const overlapNoticed = new WeakSet<object>();

/**
 * Parallel tasks may declare overlapping write roots when each runs in its own
 * worktree; admission starts them, but their merges can collide. Say which.
 */
export function announceOverlappingWriteRoots(
	deps: DispatchToolDeps,
	key: object,
	requests: ReadonlyArray<DispatchRequest>,
	positions?: ReadonlyArray<number>,
): void {
	if (deps.bus === undefined || overlapNoticed.has(key)) return;
	const isolated = requests.flatMap((request, index) => (request.worktree === true ? [index] : []));
	if (isolated.length < 2) return;
	const message = overlappingWriteRootsWarning(
		isolated.map((index) => requests[index] as DispatchRequest),
		isolated.map((index) => positions?.[index] ?? index + 1),
	);
	if (message === null) return;
	overlapNoticed.add(key);
	deps.bus.emit("run.scope_notice_raised", { code: "write_roots_overlap", level: "warning", message });
}

/** `dispatch land`: Land lands on the session's own checkout, never a path the model names. */
function workspaceCwd(deps: DependencyPlanAdmission["deps"]): string {
	return deps.getWorkspaceRoot?.() ?? deps.dispatch.owner?.().cwd ?? process.cwd();
}

export function admitLandCall(
	admission: Pick<DependencyPlanAdmission, "deps" | "markPrepared" | "trustExecution" | "fail">,
	args: Record<string, unknown>,
): Record<string, unknown> {
	if (args.discard !== undefined) {
		return admission.fail(args, "dispatch: land and discard cannot be used in the same call");
	}
	if (typeof args.land !== "string" || args.land.trim().length === 0) {
		return admission.fail(args, "dispatch: land must name a kept task branch: a run id or pancode/task/<run id>");
	}
	return admission.trustExecution(admission.markPrepared(args), {
		kind: "land",
		ref: args.land.trim(),
		cwd: workspaceCwd(admission.deps),
	});
}

/** `dispatch discard`: Discard removes kept task branches or compete groups on the host under one operator card (#78). */
export function admitDiscardCall(
	admission: Pick<DependencyPlanAdmission, "deps" | "markPrepared" | "trustExecution" | "fail">,
	args: Record<string, unknown>,
): Record<string, unknown> {
	const raw = parseJsonStringArg(args.discard);
	const list = typeof raw === "string" ? [raw] : Array.isArray(raw) ? raw : null;
	if (!list?.length || !list.every((item): item is string => typeof item === "string" && item.trim().length > 0)) {
		return admission.fail(
			args,
			"dispatch: discard must name one or more non-empty run ids, task branches, or compete groups",
		);
	}
	return admission.trustExecution(admission.markPrepared(args), {
		kind: "discard",
		refs: [...new Set(list.map((item) => item.trim()))],
		cwd: workspaceCwd(admission.deps),
	});
}
