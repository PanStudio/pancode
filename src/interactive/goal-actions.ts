// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Shared goal helpers for the thread header and `/resume` picker: projects goal entries with live
 * signals and on-demand evidence, picks the member a goal opens, notices cross-workspace resumes,
 * opens PanTerm goal member tabs, and asks one question or one evidence link on the ask-user card.
 */
import { realpathSync } from "node:fs";
import { hostname } from "node:os";
import { gitExecFileAsync } from "../core/internal-git-run.js";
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

const EVIDENCE_FRESH_MS = 15_000;
const UNKNOWN_EVIDENCE: Evidence = { plan: "unknown", git: "unknown", reasons: [] };

export interface GoalEntry {
	row: ThreadRow;
	thread: Thread;
	/** What the goal's links last read as; no reasons until the first read lands. */
	evidence: Evidence;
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
	/** Read the projection again: asynchronous thread evidence settled. */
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

const LINK_NAMES = { plan: "fleet plan", local: "branch", forge: "pull request or issue" } as const;
/** In the order the evidence reader gives its reasons. */
const LINK_KINDS = ["plan", "local", "forge"] as const;
/** `https://host/o/r/pull/12`, `host/o/r#12`, `o/r#12` or `issue o/r#12`. */
const FORGE_REF =
	/^(?:(pr|issue)\s+)?(?:https:\/\/)?(?:([\w.-]+)\/)?([\w.-]+)\/([\w.-]+)(?:#|\/(pull|issues)\/)(\d+)(?:[/?#].*)?$/iu;

/**
 * Sets, changes or removes one evidence link on the ask card. Returns the change to the goal's links, one short line
 * saying why it was refused, or null when dismissed. The evidence reader judges a link before it is saved, so nothing
 * it would never accept is stored; `gh` is only asked afterwards, off this path.
 */
export async function askGoalLink(
	{ thread, row, evidence }: GoalEntry,
	cwd: string,
	handler: AskUserHandler,
): Promise<{ [K in keyof ThreadLinks]?: ThreadLinks[K] | undefined } | string | null> {
	const linked = LINK_KINDS.filter((kind) => thread.links?.[kind]);
	const sets = LINK_KINDS.map((kind) =>
		linked.includes(kind)
			? `Change the ${LINK_NAMES[kind]} (${evidence.reasons[linked.indexOf(kind)] ?? "checking"})`
			: `Link a ${LINK_NAMES[kind]}`,
	);
	const removes = linked.map((kind) => `Remove the ${LINK_NAMES[kind]}`);
	const pick = (await askOne(handler, "Thread links", `Evidence for "${row.title}"`, [...sets, ...removes]))?.option;
	const removed = linked[removes.indexOf(pick ?? "")];
	if (removed) return { [removed]: undefined };
	const kind = LINK_KINDS[sets.indexOf(pick ?? "")];
	if (!kind) return null;
	const reader = await import("../domains/dispatch/thread-evidence.js");
	let links: ThreadLinks;
	if (kind === "forge") {
		const question = "Paste its URL, or type owner/repo#12 (issue owner/repo#12 for an issue).";
		const typed = (await askOne(handler, "Pull request or issue", question, [], true))?.text;
		if (!typed) return null;
		const [, word, host = "github.com", owner = "", repo = "", path = word, number] = FORGE_REF.exec(typed) ?? [];
		const type = path?.toLowerCase().startsWith("issue") ? "issue" : "pr";
		const forge = { host: host.toLowerCase(), owner, repo, kind: type, number: Number(number) } as const;
		if (reader.forgeLinkAllowed(forge)) return { forge };
		return "Not a github.com or GH_HOST PR or issue.";
	}
	if (kind === "plan") {
		const { listFleetRootRecords } = await import("../domains/dispatch/fleet-root-record.js");
		const roots = listFleetRootRecords()
			.filter((root) => row.members.some((meta) => meta.id === root.session))
			.sort((a, b) => b.startedAt.localeCompare(a.startedAt))
			.slice(0, 8);
		if (roots.length === 0) return "This thread has started no fleet plan.";
		const names = roots.map((root) => `${root.playbook} (${root.rootId})`);
		const picked = await askOne(handler, "Fleet plan", "Which fleet plan of this thread?", names);
		const root = roots[names.indexOf(picked?.option ?? "")];
		if (!root?.session) return null;
		links = { plan: { sessionId: root.session, rootId: root.rootId } };
	} else {
		const git = (...args: string[]): Promise<string> =>
			gitExecFileAsync(args, { cwd, encoding: "utf8", timeout: 5_000 }).then(
				({ stdout }) => stdout.trim(),
				() => "", // No repository, ref or shared history: refused below.
			);
		const worktree = await git("rev-parse", "--show-toplevel");
		if (!worktree) return `Not in a git repository: ${cwd}`;
		// Full names: a tag of the same name makes git's short form `heads/main`.
		const head = (await git("symbolic-ref", "-q", "HEAD")).replace("refs/heads/", "");
		const trunks = await git("for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads/main", "refs/heads/master");
		const trunk = trunks.split("\n").find((name) => name === "main" || name === "master") ?? "main";
		const offer = head && head !== trunk ? [`${head} into ${trunk}`] : [];
		const question = `Type "branch" or "branch into target" (${trunk} unless named).`;
		const answer = await askOne(handler, "Branch", question, offer, true);
		if (!answer) return null;
		const [, name, into = trunk] = /^(\S+)(?:\s+into\s+(\S+))?$/u.exec(answer.text ?? answer.option ?? "") ?? [];
		if (!name) return 'Type "branch" or "branch into target".';
		const branch = `refs/heads/${name}`;
		const local = await git("rev-parse", "--verify", "-q", `refs/heads/${into}`);
		const targetRef = `refs/${local ? "heads" : "remotes"}/${into}`;
		// Linked again, the branch keeps its first start: once it is merged, its merge base is its own tip.
		const prior = thread.links?.local;
		const relinked = prior?.branch === branch && prior.targetRef === targetRef;
		const startOid =
			(relinked && (await git("merge-base", prior.startOid, branch))) ||
			(await git("merge-base", targetRef, branch)) ||
			"0".repeat(40);
		links = { local: { worktree, branch, targetRef, startOid } };
	}
	const read = await reader.readThreadEvidence({ ...thread, links }, row.members, new AbortController().signal);
	return (kind === "plan" ? read.plan : read.git) === "unknown" ? `Not linked: ${read.reasons[0]}.` : links;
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
	const evidence = new Map<string, { key: string; readAt: number; value: Evidence; abort: AbortController }>();
	/** The reads of threads other than the current one, which run one at a time. */
	let others = Promise.resolve();

	const loadEvidence =
		deps.loadEvidence ?? (async () => (await import("../domains/dispatch/thread-evidence.js")).readThreadEvidence);

	/**
	 * Reads a goal when it or its links changed, and the current goal again once its last answer is old: a branch, a PR
	 * or a plan moves without the goal changing. The last answer stands meanwhile. The current goal is read at once;
	 * the others, which only the `/resume` picker lists, wait their turn.
	 */
	const evidenceFor = (thread: Thread, goalMembers: readonly SessionMeta[]): Evidence => {
		if (!thread.links) return UNKNOWN_EVIDENCE;
		const key = `${thread.revision}|${JSON.stringify(thread.links)}`;
		const last = evidence.get(thread.id);
		const cached = last?.key === key ? last : undefined;
		const current = goalMembers.some((meta) => meta.id === deps.current()?.id);
		if (cached && !(current && performance.now() - cached.readAt > EVIDENCE_FRESH_MS)) return cached.value;
		last?.abort.abort();
		const abort = new AbortController();
		// Older than any answer until its turn comes, so a goal that becomes the current one does not wait for it.
		const entry = { key, readAt: Number.NEGATIVE_INFINITY, value: cached?.value ?? UNKNOWN_EVIDENCE, abort };
		evidence.set(thread.id, entry);
		const read = async (): Promise<void> => {
			if (abort.signal.aborted) return;
			// In flight counts as fresh until it settles.
			entry.readAt = Number.POSITIVE_INFINITY;
			try {
				const value = await (await loadEvidence())(thread, goalMembers, abort.signal);
				if (abort.signal.aborted) return;
				entry.value = value;
				entry.readAt = performance.now();
				deps.refresh();
				// A plan's end is no event here, so a running one is looked at again.
				if (value.plan === "running") setTimeout(deps.refresh, EVIDENCE_FRESH_MS + 50).unref();
			} catch {
				// Missing auth, network or refs read as unknown evidence, never success.
			}
		};
		if (current) void read();
		else others = others.then(read);
		return entry.value;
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
			const evidence = evidenceFor(thread, merged);
			const row = projectThread(thread, merged, {
				currentId,
				live,
				waiting: waitingHere,
				runs,
				evidence,
			});
			entries.push({
				row,
				thread,
				evidence,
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
		// Read before its first ask was written, the session has no title to give: it is read again until it has.
		const fresh =
			rescan ||
			membersOf !== goal ||
			!members.some((meta) => meta.id === current.id && meta.firstMessagePreview !== undefined);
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
			for (const entry of evidence.values()) entry.abort.abort();
			evidence.clear();
		},
	};
}
