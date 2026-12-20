// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { statSync } from "node:fs";
import { join, sep } from "node:path";
import { ToolNames } from "../../../core/tool-names.js";
import { turnCanCallTool } from "../../../core/turn-constraints.js";
import type { MiddlewareHookRegistration } from "../../middleware/index.js";
import {
	createReadStreakRegistration,
	type MiddlewareEffect,
	type MiddlewareHookInput,
	metadataString,
	type ReadStreakClassifiers,
	type ReadStreakObserver,
} from "../../middleware/index.js";
import type { WorkerRouteHints } from "../contract.js";
import {
	changedWorkspace,
	createReadOnlyExplorationNudgeRegistration,
	EXPLORATION_NUDGE_TURN_LIMIT,
	isReadOnlyExplorationCall,
	workspaceRelativeTarget,
} from "./dispatch-nudge.js";

/**
 * Broad-survey scout nudge (XR-1).
 *
 * A survey that spans several areas of the workspace is what a parallel scout
 * dispatch is for, yet the main agent reads its way through it alone and its
 * context grows with every result. Once per user turn, when the main agent has
 * made {@link SCOUT_NUDGE_READ_THRESHOLD} succeeded read-class calls inside the
 * workspace that between them touch {@link SCOUT_NUDGE_AREA_THRESHOLD} or more
 * distinct top-level directories, and no dispatch call ran this turn, one
 * host-framed note at that tool batch's boundary suggests one parallel scout
 * dispatch with one task per area. Riding the read's own result, behind the
 * file it returned, the note drew a dispatch once in 25 firings. A turn that
 * already changed the workspace (a typed edit, write or patch, or a dispatch
 * that mutated it) is implementing, not surveying, and is never nudged; dot
 * directories such as `.pancode/` are not areas (C-21).
 *
 * Typed signals only: the tool's read class and its path arguments. Bash is
 * never counted, because its scope lives in command text (#431). The turn must
 * be able to dispatch, read from the host's turn_start capability list; a
 * worker or a session that never reports a turn_start here is never nudged.
 */

export const SCOUT_NUDGE_REGISTRATION_ID = "nudge.scout-survey";
const WORKER_ROUTE_NUDGE_REGISTRATION_ID = "nudge.worker-route";
const SCOUT_NUDGE_READ_THRESHOLD = 10;
const SCOUT_NUDGE_AREA_THRESHOLD = 3;

const AREAS_NAMED = 6;
const NONE: ReadonlyArray<MiddlewareEffect> = [];
const EMPTY_ROLES: ReadonlySet<string> = new Set();

interface ScoutSurveyTurn {
	canDispatch: boolean;
	reads: number;
	areas: Set<string>;
	dispatched: boolean;
	mutated: boolean;
	advised: boolean;
}

function buildScoutNudgeMessage(areas: ReadonlyArray<string>): string {
	const named = areas.slice(0, AREAS_NAMED).map((area) => `${area}/`);
	const rest = areas.length - named.length;
	return (
		`[PanCode] This turn made ${SCOUT_NUDGE_READ_THRESHOLD}+ reads across ${areas.length} areas ` +
		`(${named.join(", ")}${rest > 0 ? ` and ${rest} more` : ""}) without a dispatch. ` +
		`For the rest of this survey, one parallel dispatch with agent "scout" and one task per area keeps this context small; ` +
		"synthesize from the run records."
	);
}

/**
 * The top-level directory a workspace-relative target sits in, or null for the root, a root-level file or a dot
 * directory such as `.pancode/` or `.git/`, which hold tool state rather than an area of the project.
 */
function topLevelArea(within: string, workspaceRoot: string): string | null {
	if (within === "") return null;
	const segments = within.split(sep);
	const first = segments[0];
	if (first === undefined || first.length === 0 || first.startsWith(".")) return null;
	if (segments.length > 1) return first;
	try {
		return statSync(join(workspaceRoot, first)).isDirectory() ? first : null;
	} catch {
		return null;
	}
}

/** Strict: a host that did not report the turn's capabilities gets no nudge. */
function turnReportsDispatch(input: MiddlewareHookInput): boolean {
	const names = metadataString(input, "activeCapabilityNames") ?? metadataString(input, "activeToolNames");
	return names?.split(",").some((name) => name.trim() === ToolNames.Dispatch) === true;
}

function createWorkerRouteNudgeRegistration(deps: {
	workerRouteHints: () => WorkerRouteHints | null;
	constrainedByTurn: Map<string, ReadonlySet<string>>;
	setCurrentRoles: (roles: ReadonlySet<string>) => void;
}): MiddlewareHookRegistration {
	const emittedTurns = new Set<string>();
	let hasSession = false;
	let lastSessionId: string | undefined;

	const rememberBounded = <K, V>(map: Map<K, V>, key: K, value: V): void => {
		if (map.size >= EXPLORATION_NUDGE_TURN_LIMIT && !map.has(key)) {
			const oldest = map.keys().next().value;
			if (oldest !== undefined) map.delete(oldest);
		}
		map.set(key, value);
	};
	const rememberEmitted = (key: string): void => {
		if (emittedTurns.size >= EXPLORATION_NUDGE_TURN_LIMIT && !emittedTurns.has(key)) {
			const oldest = emittedTurns.values().next().value;
			if (oldest !== undefined) emittedTurns.delete(oldest);
		}
		emittedTurns.add(key);
	};

	return {
		id: WORKER_ROUTE_NUDGE_REGISTRATION_ID,
		description:
			"inject one turn-start reminder when singleton worker routes have a live concurrency or quota constraint",
		hooks: ["turn_start"],
		evaluate(input: MiddlewareHookInput): ReadonlyArray<MiddlewareEffect> {
			if (input.hook !== "turn_start") return NONE;
			if (hasSession && input.sessionId !== lastSessionId) {
				deps.constrainedByTurn.clear();
				emittedTurns.clear();
				deps.setCurrentRoles(EMPTY_ROLES);
			}
			lastSessionId = input.sessionId;
			hasSession = true;

			const userTurnId = metadataString(input, "userTurnId");
			const turnOrigin = input.metadata?.turnOrigin;
			const isContinuation = input.metadata?.requestContinuation === true || turnOrigin === "continuation";
			if (isContinuation) {
				if (userTurnId !== null && deps.constrainedByTurn.has(userTurnId)) {
					deps.setCurrentRoles(deps.constrainedByTurn.get(userTurnId) ?? EMPTY_ROLES);
				}
				return NONE;
			}

			// Reentrant turn_start with the same userTurnId keeps stored constraints without repeating the reminder.
			if (userTurnId !== null && emittedTurns.has(userTurnId)) {
				deps.setCurrentRoles(deps.constrainedByTurn.get(userTurnId) ?? EMPTY_ROLES);
				return NONE;
			}

			const operatorOrigin =
				(turnOrigin === undefined || turnOrigin === "operator") && input.metadata?.origin !== "harness";
			if (
				userTurnId === null ||
				userTurnId.length === 0 ||
				!operatorOrigin ||
				input.metadata?.nested === true ||
				input.metadata?.toolsLocked === true ||
				!turnReportsDispatch(input) ||
				!turnCanCallTool(input, ToolNames.Dispatch)
			) {
				if (userTurnId !== null && userTurnId.length > 0) {
					rememberBounded(deps.constrainedByTurn, userTurnId, EMPTY_ROLES);
				}
				deps.setCurrentRoles(EMPTY_ROLES);
				return NONE;
			}

			let hints: WorkerRouteHints | null = null;
			try {
				hints = deps.workerRouteHints();
			} catch {
				hints = null;
			}
			rememberEmitted(userTurnId);
			if (hints === null || hints.roles.length === 0 || hints.line.trim().length === 0) {
				rememberBounded(deps.constrainedByTurn, userTurnId, EMPTY_ROLES);
				deps.setCurrentRoles(EMPTY_ROLES);
				return NONE;
			}
			const roles = new Set(hints.roles);
			rememberBounded(deps.constrainedByTurn, userTurnId, roles);
			deps.setCurrentRoles(roles);
			return [
				{
					kind: "inject_reminder",
					audience: "model",
					severity: "info",
					message: hints.line,
				},
			];
		},
	};
}

function createScoutNudgeRegistration(
	deps: {
		workspaceRoot?: () => string;
		scoutAdvisedTurns?: Set<string>;
		isScoutConstrained?: (turnId: string | undefined) => boolean;
	} = {},
): MiddlewareHookRegistration {
	const byTurn = new Map<string, ScoutSurveyTurn>();
	// Workspace-relative roots of skills loaded this session: reading a skill's own files is not surveying hub/.
	const skillRoots = new Set<string>();
	return {
		id: SCOUT_NUDGE_REGISTRATION_ID,
		description: "suggest one parallel scout dispatch when a turn's reads span several top-level directories",
		hooks: ["turn_start", "before_tool", "after_tool"],
		evidence: "count:read-class-calls-and-areas@user-turn",
		settles: true,
		evaluate(input: MiddlewareHookInput): ReadonlyArray<MiddlewareEffect> {
			if (input.hook === "turn_start") {
				const key = metadataString(input, "userTurnId");
				if (key === null || key.length === 0) return NONE;
				const existing = byTurn.get(key);
				// An in-run continuation of the same user turn refreshes the surface and keeps the counts.
				if (existing !== undefined) {
					existing.canDispatch = turnReportsDispatch(input);
					return NONE;
				}
				if (byTurn.size >= EXPLORATION_NUDGE_TURN_LIMIT) {
					const oldest = byTurn.keys().next().value;
					if (oldest !== undefined) byTurn.delete(oldest);
				}
				byTurn.set(key, {
					canDispatch: turnReportsDispatch(input),
					reads: 0,
					areas: new Set(),
					dispatched: false,
					mutated: false,
					advised: false,
				});
				return NONE;
			}
			if (input.hook !== "before_tool" && input.hook !== "after_tool") return NONE;
			if (input.metadata?.origin === "harness" || input.turnId === undefined) return NONE;
			const root = deps.workspaceRoot?.() ?? process.cwd();
			const baseDir = input.toolResultDetails?.baseDir;
			if (
				input.hook === "after_tool" &&
				input.toolName === ToolNames.Context &&
				input.metadata?.resultKind === "ok" &&
				typeof baseDir === "string"
			) {
				const skillRoot = workspaceRelativeTarget({ ...input, toolArgs: { path: baseDir } }, root);
				if (skillRoot) skillRoots.add(skillRoot);
			}
			const turn = byTurn.get(input.turnId);
			if (turn === undefined || turn.advised || turn.mutated) return NONE;
			if (changedWorkspace(input, root)) {
				turn.mutated = true;
				return NONE;
			}
			if (input.toolName === ToolNames.Dispatch) {
				turn.dispatched = true;
				return NONE;
			}
			if (input.hook !== "after_tool" || input.metadata?.resultKind !== "ok") return NONE;
			if (!turn.canDispatch || turn.dispatched) return NONE;
			if (!isReadOnlyExplorationCall(input, root)) return NONE;
			const within = workspaceRelativeTarget(input, root);
			if (within === null) return NONE;
			turn.reads += 1;
			const area = topLevelArea(within, root);
			const inSkill = [...skillRoots].some((skill) => within === skill || within.startsWith(`${skill}${sep}`));
			if (area !== null && !inSkill) turn.areas.add(area);
			if (turn.reads < SCOUT_NUDGE_READ_THRESHOLD || turn.areas.size < SCOUT_NUDGE_AREA_THRESHOLD) return NONE;
			if (deps.isScoutConstrained?.(input.turnId) === true) return NONE;
			turn.advised = true;
			if (deps.scoutAdvisedTurns !== undefined) {
				if (deps.scoutAdvisedTurns.size >= EXPLORATION_NUDGE_TURN_LIMIT && !deps.scoutAdvisedTurns.has(input.turnId)) {
					const oldest = deps.scoutAdvisedTurns.values().next().value;
					if (oldest !== undefined) deps.scoutAdvisedTurns.delete(oldest);
				}
				deps.scoutAdvisedTurns.add(input.turnId);
			}
			return [
				{ kind: "inject_reminder", message: buildScoutNudgeMessage([...turn.areas]), severity: "info", audience: "model" },
			];
		},
	};
}

/**
 * The exploration advisories the main session registers together: the follow-up Scout advisory, the in-turn scout
 * nudge and, when the composition supplies its classifiers, the no-progress read streak, reporting what it sees to
 * `readStreakObserver` when one is given (the outcome ledger, X4) and handing a gated streak's stall to
 * `readStreakStall` (X7).
 */
export function createExplorationNudgeRegistrations(
	deps: {
		workspaceRoot?: () => string;
		readStreak?: ReadStreakClassifiers;
		readStreakObserver?: ReadStreakObserver;
		readStreakStall?: (detail: string) => void;
		workerRouteHints?: () => WorkerRouteHints | null;
		onConstrainedWorkerRoles?: (roles: ReadonlySet<string>) => void;
	} = {},
): ReadonlyArray<MiddlewareHookRegistration> {
	const { readStreak, readStreakObserver, readStreakStall, workerRouteHints, onConstrainedWorkerRoles, ...shared } =
		deps;
	const scoutAdvisedTurns = new Set<string>();
	const constrainedByTurn = new Map<string, ReadonlySet<string>>();
	let currentRoles: ReadonlySet<string> = EMPTY_ROLES;
	const setCurrentRoles = (roles: ReadonlySet<string>): void => {
		currentRoles = roles;
		onConstrainedWorkerRoles?.(roles);
	};
	const isScoutConstrained =
		workerRouteHints === undefined
			? undefined
			: (turnId: string | undefined): boolean => {
					const roles = (turnId !== undefined ? constrainedByTurn.get(turnId) : undefined) ?? currentRoles;
					return roles.has("scout");
				};
	return [
		...(workerRouteHints !== undefined
			? [
					createWorkerRouteNudgeRegistration({
						workerRouteHints,
						constrainedByTurn,
						setCurrentRoles,
					}),
				]
			: []),
		createReadOnlyExplorationNudgeRegistration({
			...shared,
			scoutAdvisedTurns,
			...(isScoutConstrained !== undefined ? { isScoutConstrained } : {}),
		}).registration,
		createScoutNudgeRegistration({
			...shared,
			scoutAdvisedTurns,
			...(isScoutConstrained !== undefined ? { isScoutConstrained } : {}),
		}),
		...(readStreak !== undefined
			? [
					createReadStreakRegistration({
						...shared,
						classifiers: readStreak,
						...(readStreakObserver !== undefined ? { observer: readStreakObserver } : {}),
						...(readStreakStall !== undefined ? { stall: readStreakStall } : {}),
					}),
				]
			: []),
	];
}
