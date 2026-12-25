// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Shared goal helpers for the thread header and `/resume` picker: projects goal entries with live
 * signals and on-demand evidence, picks the member a goal opens, notices cross-workspace resumes,
 * opens PanTerm goal member tabs, and asks a single confirmation question on the ask-user card.
 */
import { realpathSync } from "node:fs";
import { hostname } from "node:os";
import { shellJoin } from "../core/shell-quote.js";
import type { SessionMeta } from "../domains/session/contract.js";
import {
	effectiveThreadId,
	listGoalMembers,
	projectThread,
	sessionActivityAt,
	threadForMember,
} from "../domains/session/index.js";
import type {
	Evidence,
	ReadThreadEvidence,
	Thread,
	ThreadLinks,
	ThreadRow,
	ThreadRun,
} from "../domains/session/thread-contract.js";
import { listLiveSessions } from "../lib/heartbeat/heartbeat.js";
import { otherProcessSessionState, sessionLiveOwner } from "../lib/heartbeat/live-owner.js";
import { openPantermTab } from "../lib/panterm/control.js";
import type { PantermOpenTabRequest } from "../lib/panterm/control-types.js";
import { openThreadTab } from "../lib/panterm/thread-tabs.js";
import type { AskUserHandler, AskUserResult } from "../tools/ask-user.js";
import { rowNeedsInput } from "./activity-marks.js";
import { completedRunFailure, type DispatchBoardRow, isTerminalStatus } from "./dispatch-row-model.js";

const UNKNOWN_EVIDENCE: Evidence = { plan: "unknown", git: "unknown", reasons: [] };

export interface GoalEntry {
	row: ThreadRow;
	thread: Thread;
	links?: ThreadLinks;
	/** A member is open in another process and idle there. */
	openIdle?: true;
	/** Live states for members currently held by another process. */
	liveMembers?: ReadonlyMap<string, { readonly state: "running" | "waiting" | "idle"; readonly host?: string }>;
}

interface GoalProjectionDeps {
	current(): SessionMeta | null;
	waitingSessionId(): string | null;
	/** Live and recent dispatch board rows, terminal included. */
	rows(): ReadonlyArray<DispatchBoardRow>;
	/** Repaint when asynchronous thread evidence settles. */
	refresh(): void;
	/** Test seam for the evidence reader; production loads it lazily so other surfaces never evaluate it. */
	loadEvidence?: () => Promise<ReadThreadEvidence>;
}

export interface GoalProjection {
	/** The current session's goal projected with live signals, or null when unlisted. */
	readCurrent(rescan: boolean): GoalEntry | null;
	/** `/resume` grouping: goals of the given sessions plus their other members. */
	rowsFor(sessions: readonly SessionMeta[]): readonly ThreadRow[];
	dispose(): void;
}

function realFolder(path: string | undefined): string | null {
	try {
		return path ? realpathSync(path) : null;
	} catch {
		return null;
	}
}

/**
 * One process owns one workspace, so a session recorded in another folder that still exists opens there, never
 * here: the notice says where and how. A gone folder returns null; the resume path's folder choice owns it.
 */
export function openElsewhereNotice(meta: SessionMeta | null | undefined): string | null {
	const folder = realFolder(meta?.cwd);
	if (!meta?.cwd || folder === null || folder === realFolder(process.cwd())) return null;
	return `session ${meta.id} lives in ${meta.cwd}; open it there: ${shellJoin(["cd", meta.cwd])} && pancode --resume ${meta.id}`;
}

/**
 * The member a goal opens: the projection's preferred one (current, else most recent) when it is in `folder`,
 * else the most recently active member there, else the preferred one, whose notice then says where it lives.
 */
export function goalMemberToOpen(
	row: ThreadRow,
	members: readonly SessionMeta[] = row.members,
	folder: string = process.cwd(),
): SessionMeta | undefined {
	const here = realFolder(folder);
	const preferred = members.find((meta) => meta.id === row.sessionId);
	if (preferred && (row.current || realFolder(preferred.cwd) === here)) return preferred;
	const local = members
		.filter((meta) => realFolder(meta.cwd) === here)
		.sort((a, b) =>
			sessionActivityAt(b) > sessionActivityAt(a) ? 1 : sessionActivityAt(b) < sessionActivityAt(a) ? -1 : 0,
		);
	return local[0] ?? preferred ?? members[0];
}

function isAttachLaunch(launch: PantermOpenTabRequest, sessionId: string): boolean {
	const args = launch.args;
	return (
		args !== undefined &&
		args.length >= 3 &&
		args[args.length - 3] === "session" &&
		args[args.length - 2] === "attach" &&
		args[args.length - 1] === sessionId
	);
}

/** A live owner prevents a second resume, not a focus by heartbeat after a tab rename or an attach observer. */
export function openGoalMemberTab(row: ThreadRow, member: SessionMeta) {
	return openThreadTab(
		{ threadId: row.id, title: row.title, home: member.cwd, sessionId: member.id },
		{
			openTab: async (launch, options) =>
				isAttachLaunch(launch, member.id) || sessionLiveOwner(member) === null
					? openPantermTab(launch, options)
					: { ok: false, error: `"${row.title}" is open in another PanCode; switch to that window.` },
		},
	);
}

/** One question on the operator's ask card; null when cancelled, timed out or answered by automation. */
export async function askOne(
	handler: AskUserHandler,
	header: string,
	question: string,
	options: string[],
	text = false,
): Promise<{ option?: string; text?: string } | null> {
	return chosen(
		await handler([
			{ header, question, options: options.map((label) => ({ label })), ...(text ? {} : { fixedChoices: true }) },
		]),
	);
}

function chosen(result: AskUserResult): { option?: string; text?: string } | null {
	if (result.cancelled || result.timedOut !== undefined) return null;
	const answer = result.answers[0];
	if (!answer || answer.auto || answer.scripted) return null;
	return {
		...(answer.options?.[0] !== undefined ? { option: answer.options[0] } : {}),
		...(answer.value?.trim() ? { text: answer.value.trim() } : {}),
	};
}

function threadRuns(rows: ReadonlyArray<DispatchBoardRow>): ThreadRun[] {
	const byId = new Map<string, ThreadRun>();
	for (const row of rows) {
		if (!row.sessionId || row.foreign === true) continue;
		const steps = row.plan?.steps;
		byId.set(row.runId, {
			runId: row.runId,
			sessionId: row.sessionId,
			...(row.plan ? { rootId: row.plan.rootId } : {}),
			live: !isTerminalStatus(row.status),
			needsYou: rowNeedsInput(row),
			completed: row.status === "completed" && completedRunFailure(row) === null,
			...(steps && steps.length > 0 && row.plan?.rootId === row.runId
				? {
						steps: {
							done: steps.filter((step) => ["passed", "failed", "replayed"].includes(step.state)).length,
							total: steps.length,
						},
					}
				: {}),
		});
	}
	return [...byId.values()];
}

export function createGoalProjection(deps: GoalProjectionDeps): GoalProjection {
	/** The current goal's members as last read, and the goal they were read for. */
	let members: readonly SessionMeta[] = [];
	let membersOf: string | null = null;
	const evidence = new Map<string, { key: string; value: Evidence | null; abort: AbortController }>();
	let disposed = false;

	const loadEvidence =
		deps.loadEvidence ?? (async () => (await import("../domains/dispatch/thread-evidence.js")).readThreadEvidence);

	/** Starts the read once per goal identity, revision and links; a stale reply is discarded. */
	const evidenceFor = (thread: Thread, goalMembers: readonly SessionMeta[]): Evidence => {
		if (!thread.links) return UNKNOWN_EVIDENCE;
		const key = `${thread.revision}|${JSON.stringify(thread.links)}`;
		const cached = evidence.get(thread.id);
		if (cached?.key === key) return cached.value ?? UNKNOWN_EVIDENCE;
		cached?.abort.abort();
		const entry = { key, value: null as Evidence | null, abort: new AbortController() };
		evidence.set(thread.id, entry);
		void loadEvidence()
			.then((read) => read(thread, goalMembers, entry.abort.signal))
			.then(
				(value) => {
					if (disposed || evidence.get(thread.id) !== entry || entry.abort.signal.aborted) return;
					entry.value = value;
					deps.refresh();
				},
				() => {
					// Missing auth, network or refs read as unknown evidence, never success.
				},
			);
		return UNKNOWN_EVIDENCE;
	};

	const group = (list: readonly SessionMeta[]): Map<string, SessionMeta[]> => {
		const groups = new Map<string, SessionMeta[]>();
		for (const meta of list) {
			const id = effectiveThreadId(meta);
			const bucket = groups.get(id);
			if (bucket) bucket.push(meta);
			else groups.set(id, [meta]);
		}
		return groups;
	};

	/** Headers by goal id, read with the member scan so a live repaint never touches the filesystem. */
	const headers = new Map<string, Thread | null>();
	const header = (id: string, member: SessionMeta, fresh: boolean): Thread | null => {
		if (!fresh && headers.has(id)) return headers.get(id) ?? null;
		let thread: Thread | null;
		try {
			thread = threadForMember(member);
		} catch {
			// A malformed header stays out of navigation; the store reports it with its path on use.
			thread = null;
		}
		headers.set(id, thread);
		return thread;
	};

	const project = (groups: Map<string, SessionMeta[]>, fresh: boolean): GoalEntry[] => {
		const current = deps.current();
		const currentId = current?.id ?? null;
		const waiting = deps.waitingSessionId();
		const runs = threadRuns(deps.rows());
		const self = { host: hostname(), pid: process.pid };
		// Read the live directory once per projection instead of probing each historical session on disk.
		const liveViews = new Map(listLiveSessions().sessions.map((view) => [view.record.id, view] as const));
		const entries: GoalEntry[] = [];
		for (const [id, goalMembers] of groups) {
			const merged = goalMembers.map((meta) => (meta.id === currentId && current ? { ...meta, ...current } : meta));
			const [first] = merged;
			const thread = first ? header(id, first, fresh) : null;
			if (!first || !thread) continue;
			const live = new Set<string>();
			const waitingHere = new Set(waiting ? [waiting] : []);
			let openIdle = false;
			const liveMembers = new Map<string, { readonly state: "running" | "waiting" | "idle"; readonly host?: string }>();
			for (const meta of merged) {
				if (meta.id === currentId) continue;
				const view = liveViews.get(meta.id);
				const state = otherProcessSessionState(view, meta, self);
				if (state !== null) {
					const metaHost = typeof meta.owner?.host === "string" ? meta.owner.host : undefined;
					const host = view?.record.host ?? metaHost;
					liveMembers.set(meta.id, { state, ...(host ? { host } : {}) });
				}
				if (state === "waiting") waitingHere.add(meta.id);
				else if (state === "idle") openIdle = true;
				else if (state === "running") live.add(meta.id);
			}
			const row = projectThread(thread, merged, {
				currentId,
				live,
				waiting: waitingHere,
				runs,
				evidence: evidenceFor(thread, merged),
			});
			entries.push({
				row,
				thread,
				...(thread.links ? { links: thread.links } : {}),
				...(openIdle ? { openIdle } : {}),
				...(liveMembers.size > 0 ? { liveMembers } : {}),
			});
		}
		return entries;
	};

	const readCurrent = (rescan: boolean): GoalEntry | null => {
		const current = deps.current();
		if (!current) return null;
		const goal = effectiveThreadId(current);
		const fresh = rescan || membersOf !== goal || !members.some((meta) => meta.id === current.id);
		if (fresh) {
			const listed = listGoalMembers(new Set([goal]));
			members = listed.some((meta) => meta.id === current.id) ? listed : [current, ...listed];
			membersOf = goal;
			headers.clear();
		}
		return project(group(members), fresh).find((entry) => entry.row.current) ?? null;
	};

	const rowsFor = (sessions: readonly SessionMeta[]): readonly ThreadRow[] => {
		const all = listGoalMembers(new Set(sessions.map(effectiveThreadId)));
		const listed = new Set(sessions.map((meta) => meta.id));
		return project(group([...sessions, ...all.filter((meta) => !listed.has(meta.id))]), true).map((entry) => entry.row);
	};

	return {
		readCurrent,
		rowsFor,
		dispose: () => {
			disposed = true;
			for (const entry of evidence.values()) entry.abort.abort();
			evidence.clear();
		},
	};
}
