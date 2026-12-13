// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Goal threads for the interactive navigation surfaces: reads goals for the rail snapshot and the `/resume`
 * picker, and runs every goal mutation behind the operator's confirmation on the ask-user card. Evidence reads
 * are asynchronous, on demand, cached by goal identity and revision, and never run in render.
 */
import { realpathSync } from "node:fs";
import { hostname } from "node:os";
import { gitExecFileAsync } from "../core/internal-git-run.js";
import { shellJoin } from "../core/shell-quote.js";
import type { SessionMeta } from "../domains/session/contract.js";
import {
	attachToMemberGoal,
	editMemberGoal,
	effectiveThreadId,
	listGoalMembers,
	moveGoalMember,
	projectThread,
	sessionActivityAt,
	threadForMember,
	threadHome,
} from "../domains/session/index.js";
import type {
	Evidence,
	MemberRef,
	ReadThreadEvidence,
	Thread,
	ThreadLinks,
	ThreadRow,
	ThreadRun,
} from "../domains/session/thread-contract.js";
import { sanitizeCallTargetText } from "../lib/call-target/call-target.js";
import { listLiveSessions } from "../lib/heartbeat/heartbeat.js";
import { otherProcessSessionState, sessionLiveOwner } from "../lib/heartbeat/live-owner.js";
import { openPantermTab } from "../lib/panterm/control.js";
import type { PantermOpenTabRequest } from "../lib/panterm/control-types.js";
import { openThreadTab, threadTabsAvailable } from "../lib/panterm/thread-tabs.js";
import type { AskUserHandler, AskUserResult } from "../tools/ask-user.js";
import { completedRunFailure, type DispatchBoardRow, isTerminalStatus } from "./dispatch-row-model.js";
import { isWithin } from "./folder-rail-ops.js";
import { confirmAndStopLiveSession } from "./session-stop-action.js";
import type { SidebarGoalAction, SidebarGoalActionResult } from "./sidebar-nav.js";
import { rowNeedsInput, type SidebarGoalScope, type SidebarGoalSectionId } from "./sidebar-nav-model.js";

const UNKNOWN_EVIDENCE: Evidence = { plan: "unknown", git: "unknown", reasons: [] };
const GIT_TIMEOUT_MS = 5_000;
const FORGE_HOSTS: ReadonlySet<string> = new Set(["github.com"]);

interface GoalNavDeps {
	current(): SessionMeta | null;
	waitingSessionId(): string | null;
	/** Live and recent dispatch board rows, terminal included. */
	rows(): ReadonlyArray<DispatchBoardRow>;
	/** Why the current conversation cannot be left now (turn in flight, draft), or null. */
	leaveBlocker(): string | null;
	/** The operator-initiated ask-user card. */
	ask: AskUserHandler;
	resumeSession(sessionId: string): void;
	startNewSession(threadId: string): Promise<void>;
	/** Re-read goals and repaint the rail. */
	refresh(): void;
	/** Optional info notice sink; when absent, done notices ride on `SidebarGoalActionResult`. */
	notify?: (text: string) => void;
	/** Test seam for the evidence reader; production loads it lazily so other surfaces never evaluate it. */
	loadEvidence?: () => Promise<ReadThreadEvidence>;
}

export interface GoalEntry {
	row: ThreadRow;
	thread: Thread;
	links?: ThreadLinks;
	/** A member is open in another process and idle there. */
	openIdle?: true;
	/** Live states for members currently held by another process. */
	liveMembers?: ReadonlyMap<string, { readonly state: "running" | "waiting" | "idle"; readonly host?: string }>;
}

export interface GoalNav {
	/** Goals of every member this process may list, projected with live signals. `rescan` re-lists members. */
	read(rescan: boolean): readonly GoalEntry[];
	/** `/resume` grouping: goals of the given sessions plus their other members. */
	rowsFor(sessions: readonly SessionMeta[]): readonly ThreadRow[];
	scope: SidebarGoalScope;
	expanded: Set<string>;
	shownSections: Set<SidebarGoalSectionId>;
	run(action: SidebarGoalAction): Promise<SidebarGoalActionResult>;
	/** The goal of the session open here, if listed. */
	currentEntry(): GoalEntry | undefined;
	/** Attach `folder` to the current goal as a full workspace root, after the operator confirms. */
	attachFolder(folder: string): Promise<SidebarGoalActionResult>;
	/** Why work is live in `folder` or below it (a live member, a running worker), or null. */
	liveIn(folder: string): string | null;
	dispose(): void;
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const blocked = (reason: string): SidebarGoalActionResult => ({ status: "blocked", reason });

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

async function git(cwd: string, args: string[]): Promise<string | null> {
	try {
		const { stdout } = await gitExecFileAsync(["--no-optional-locks", ...args], {
			cwd,
			encoding: "utf8",
			timeout: GIT_TIMEOUT_MS,
		});
		return stdout.trim();
	} catch {
		// A failing command, timeout or unreadable repository is unknown; the link is refused.
		return null;
	}
}

/** `https://github.com/o/r/pull/12`, `github.com/o/r#12` or `o/r#12` (github.com). */
function parseForgeRef(text: string, kind: "pr" | "issue"): NonNullable<ThreadLinks["forge"]> | null {
	const url = /^(?:https:\/\/)?([a-z0-9.-]+)\/([\w.-]+)\/([\w.-]+)\/(pull|issues)\/(\d+)\/?$/iu.exec(text);
	const short = /^(?:([a-z0-9.-]+)\/)?([\w.-]+)\/([\w.-]+)#(\d+)$/iu.exec(text);
	const [host, owner, repo, number] = url
		? [url[1], url[2], url[3], url[5]]
		: short
			? [short[1] ?? "github.com", short[2], short[3], short[4]]
			: [];
	if (url && (url[4] === "pull") !== (kind === "pr")) return null;
	const n = Number(number);
	if (!host || !owner || !repo || !FORGE_HOSTS.has(host.toLowerCase()) || !Number.isSafeInteger(n) || n <= 0)
		return null;
	return { host: host.toLowerCase(), owner, repo, kind, number: n };
}

export function createGoalNav(deps: GoalNavDeps): GoalNav {
	let members: readonly SessionMeta[] | null = null;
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

	const read = (rescan: boolean): readonly GoalEntry[] => {
		const current = deps.current();
		const fresh = members === null || rescan || (current !== null && !members.some((meta) => meta.id === current.id));
		if (fresh) {
			const listed = listGoalMembers();
			members = current && !listed.some((meta) => meta.id === current.id) ? [current, ...listed] : listed;
			headers.clear();
		}
		return project(group(members ?? []), fresh);
	};

	const rowsFor = (sessions: readonly SessionMeta[]): readonly ThreadRow[] => {
		const all = listGoalMembers();
		const wanted = new Set(sessions.map(effectiveThreadId));
		const groups = group([...sessions, ...all.filter((meta) => !sessions.some((s) => s.id === meta.id))]);
		for (const id of [...groups.keys()]) if (!wanted.has(id)) groups.delete(id);
		return project(groups, true).map((entry) => entry.row);
	};

	const entryFor = (threadId: string): GoalEntry | undefined => read(false).find((entry) => entry.row.id === threadId);

	const ask = (header: string, question: string, options: string[], text = false) =>
		askOne(deps.ask, header, question, options, text);

	const confirm = async (header: string, question: string, yes: string): Promise<boolean> =>
		(await ask(header, question, [yes, "Cancel"]))?.option === yes;

	const edit = async (
		member: MemberRef,
		change: Parameters<typeof editMemberGoal>[1],
	): Promise<SidebarGoalActionResult> => {
		try {
			editMemberGoal(member, change);
		} catch (error) {
			// A stale observation is refused by the store; re-read so the next offer is current.
			deps.refresh();
			return blocked(errorText(error));
		}
		deps.refresh();
		return { status: "done" };
	};

	/**
	 * In PanTerm a goal opens in its own tab (product spec §2): focused when open, else one resuming the member that
	 * lives in the goal's home (its first folder, else its scratch directory; spec §1), else its preferred member. The
	 * tab starts in that member's own folder, the only place `--resume` finds it.
	 */
	const openGoalTab = async (entry: GoalEntry): Promise<SidebarGoalActionResult> => {
		let home: string | undefined;
		try {
			home = threadHome(entry.thread);
		} catch {
			// No scratch directory only loses the preference; the member still opens where it lives.
		}
		const member = goalMemberToOpen(entry.row, entry.row.members, home);
		if (!member) return blocked("This goal has no session to open.");
		const result = await openGoalMemberTab(entry.row, member);
		return result.ok ? { status: "done" } : blocked(`Could not open its tab: ${result.error}`);
	};

	const openGoal = async (threadId: string): Promise<SidebarGoalActionResult> => {
		const entry = entryFor(threadId);
		if (!entry) return blocked("This goal is no longer listed.");
		const currentId = deps.current()?.id;
		if (entry.row.members.some((meta) => meta.id === currentId)) return { status: "done" };
		if (threadTabsAvailable()) return openGoalTab(entry);
		const reason = deps.leaveBlocker();
		if (reason) return blocked(reason);
		const member = goalMemberToOpen(entry.row);
		const elsewhere = openElsewhereNotice(member);
		if (!member || elsewhere) return blocked(elsewhere ?? "This goal has no session to open.");
		deps.resumeSession(member.id);
		return { status: "done" };
	};

	const linkLocal = async (entry: GoalEntry, member: MemberRef): Promise<SidebarGoalActionResult> => {
		const meta = entry.row.members.find((m) => m.id === member.sessionId);
		const cwd = meta?.cwd;
		if (!cwd) return blocked("This session has no recorded folder.");
		const worktree = await git(cwd, ["rev-parse", "--show-toplevel"]);
		const branch = worktree ? await git(worktree, ["symbolic-ref", "-q", "HEAD"]) : null;
		if (!worktree || !branch?.startsWith("refs/heads/")) return blocked("The session's folder is not on a local branch.");
		const target = await ask(
			"Link branch",
			`Link ${branch.slice(11)} in ${worktree}. Which branch does it ship into? Type a branch name.`,
			["main"],
			true,
		);
		const name = target?.text ?? target?.option;
		if (!name) return { status: "cancelled" };
		const targetRef = name.startsWith("refs/heads/") ? name : `refs/heads/${name}`;
		const verified = await git(worktree, ["check-ref-format", targetRef]);
		const targetOid =
			verified !== null ? await git(worktree, ["rev-parse", "--verify", "-q", `${targetRef}^{commit}`]) : null;
		if (!targetOid || targetRef === branch) return blocked(`${targetRef} is not a distinct local branch.`);
		const startOid = await git(worktree, ["merge-base", branch, targetRef]);
		if (!startOid) return blocked(`${branch} and ${targetRef} share no history.`);
		const ok = await confirm(
			"Link branch",
			`Goal "${entry.row.title}": ${branch.slice(11)} forks from ${targetRef.slice(11)} at ${startOid.slice(0, 12)}. ` +
				"It counts as shipped once it advances past that commit and the target contains its tip.",
			"Link",
		);
		if (!ok) return { status: "cancelled" };
		return edit(member, { kind: "links", links: { ...entry.links, local: { worktree, branch, targetRef, startOid } } });
	};

	const linkForge = async (entry: GoalEntry, member: MemberRef): Promise<SidebarGoalActionResult> => {
		const kind = await ask("Link PR or issue", `Link goal "${entry.row.title}" to`, ["Pull request", "Issue"]);
		if (!kind?.option || kind.option === "Cancel") return { status: "cancelled" };
		const forgeKind = kind.option === "Issue" ? "issue" : "pr";
		const ref = await ask("Link PR or issue", "Type owner/repo#number or its github.com URL.", [], true);
		if (!ref?.text) return { status: "cancelled" };
		const forge = parseForgeRef(ref.text, forgeKind);
		if (!forge) return blocked("Use owner/repo#number or a github.com URL of that kind.");
		return edit(member, { kind: "links", links: { ...entry.links, forge } });
	};

	const linkPlan = async (entry: GoalEntry, member: MemberRef): Promise<SidebarGoalActionResult> => {
		const owned = new Set(entry.row.members.map((meta) => meta.id));
		const roots = deps
			.rows()
			.filter((row) => row.plan && row.sessionId && owned.has(row.sessionId) && row.plan.rootId === row.runId);
		if (roots.length === 0) return blocked("No fleet plan started by this goal's sessions is on the board.");
		const labels = roots.map(
			(row, index) => `${index + 1}. ${sanitizeCallTargetText(row.plan?.name ?? row.runId)} (${row.status})`,
		);
		const pick = await ask("Link fleet plan", `Link goal "${entry.row.title}" to`, labels);
		const root = roots[labels.indexOf(pick?.option ?? "")];
		if (!root?.sessionId || !root.plan) return { status: "cancelled" };
		return edit(member, {
			kind: "links",
			links: { ...entry.links, plan: { sessionId: root.sessionId, rootId: root.plan.rootId } },
		});
	};

	const move = async (member: MemberRef): Promise<SidebarGoalActionResult> => {
		const goals = read(true);
		const source = goals.find((entry) => entry.row.id === member.threadId);
		const meta = source?.row.members.find((m) => m.id === member.sessionId);
		if (!source || !meta) return blocked("This session is no longer in that goal.");
		if (meta.id === deps.current()?.id) {
			const reason = deps.leaveBlocker();
			if (reason) return blocked(reason);
		}
		const targets = goals.filter((entry) => entry.row.id !== source.row.id && entry.row.state !== "Archived");
		if (targets.length === 0) return blocked("There is no other open goal to move it to.");
		const labels = targets.map((entry, index) => `${index + 1}. ${entry.row.title}`);
		const folder = sanitizeCallTargetText(meta.cwd ?? "") || "no folder";
		const session = sanitizeCallTargetText(meta.name ?? meta.firstMessagePreview ?? "") || meta.id.slice(0, 8);
		const pick = await ask("Move session", `Move "${session}" (${folder}) out of "${source.row.title}" to`, labels);
		const target = targets[labels.indexOf(pick?.option ?? "")];
		if (!target) return { status: "cancelled" };
		const last = source.row.members.length === 1;
		if (
			last &&
			!(await confirm(
				"Move session",
				`"${source.row.title}" has no other session; it disappears from navigation. Nothing is deleted.`,
				"Move it",
			))
		) {
			return { status: "cancelled" };
		}
		try {
			moveGoalMember(
				member,
				{ sessionId: target.row.sessionId, threadId: target.row.id, revision: target.row.revision },
				last,
			);
		} catch (error) {
			// A stale observation is refused by the store; re-read so the next offer is current.
			deps.refresh();
			return blocked(errorText(error));
		}
		deps.refresh();
		return { status: "done" };
	};

	const run = async (action: SidebarGoalAction): Promise<SidebarGoalActionResult> => {
		switch (action.kind) {
			case "open-goal":
				return openGoal(action.threadId);
			case "toggle-goal":
				if (!nav.expanded.delete(action.threadId)) nav.expanded.add(action.threadId);
				deps.refresh();
				return { status: "done" };
			case "goal-filter":
				nav.scope = action.scope;
				deps.refresh();
				return { status: "done" };
			case "goal-section":
				if (!nav.shownSections.delete(action.section)) nav.shownSections.add(action.section);
				deps.refresh();
				return { status: "done" };
			case "goal-move":
				return move(action.member);
			case "stop-session": {
				if (action.sessionId === deps.current()?.id) return blocked("Use /quit to end the current session.");
				const outcome = await confirmAndStopLiveSession({
					ask: deps.ask,
					sessionId: action.sessionId,
					label: action.label,
					reason: "goal rail stop",
				});
				if (disposed || outcome.status === "cancelled") return { status: "cancelled" };
				deps.refresh();
				if (!outcome.ok) return blocked(outcome.text);
				if (deps.notify !== undefined) {
					deps.notify(outcome.text);
					return { status: "done" };
				}
				return { status: "done", notice: outcome.text };
			}
			case "goal-continue": {
				const reason = deps.leaveBlocker();
				if (reason) return blocked(reason);
				const current = deps.current();
				const founder = entryFor(action.member.threadId)?.row.members.find((m) => m.id === action.member.sessionId);
				if (!founder) return blocked("This goal is no longer listed.");
				try {
					// Materialize the header first; the session domain refuses a missing one before parking anything.
					const threadId = attachToMemberGoal(founder);
					if (threadId !== action.member.threadId) return blocked("Goal membership changed; refresh first.");
					await deps.startNewSession(threadId);
				} catch (error) {
					return blocked(errorText(error));
				}
				if (deps.current()?.id === current?.id) return blocked("The new session did not start.");
				deps.refresh();
				return { status: "done" };
			}
			case "goal-unlink": {
				const entry = entryFor(action.member.threadId);
				if (!entry) return blocked("This goal is no longer listed.");
				const { [action.link]: _dropped, ...links } = entry.links ?? {};
				return edit(action.member, { kind: "links", links });
			}
			case "goal-link": {
				const entry = entryFor(action.member.threadId);
				if (!entry) return blocked("This goal is no longer listed.");
				if (action.link === "plan") return linkPlan(entry, action.member);
				if (action.link === "local") return linkLocal(entry, action.member);
				return linkForge(entry, action.member);
			}
			case "goal-edit": {
				const entry = entryFor(action.member.threadId);
				if (!entry) return blocked("This goal is no longer listed.");
				const title = entry.row.title;
				switch (action.edit) {
					case "rename": {
						const answer = await ask("Rename goal", `New title for "${title}"`, [], true);
						return answer?.text ? edit(action.member, { kind: "rename", title: answer.text }) : { status: "cancelled" };
					}
					case "settle":
					case "archive": {
						if (entry.row.state === "Needs you" || entry.row.activeRuns > 0) {
							return blocked("Finish the goal's live work and answer its requests first.");
						}
						const settle = action.edit === "settle";
						const ok = await confirm(
							settle ? "Settle goal" : "Archive goal",
							settle
								? `Mark "${title}" settled. Its sessions, runs and links are kept.`
								: `Archive "${title}". It leaves ordinary lists; nothing is deleted and Restore brings it back.`,
							settle ? "Settle" : "Archive",
						);
						if (!ok) return { status: "cancelled" };
						return edit(action.member, { kind: "disposition", value: settle ? "settled" : "archived" });
					}
					case "reopen":
						return edit(action.member, { kind: "disposition", value: "open" });
					case "park":
						return edit(action.member, { kind: "disposition", value: "parked" });
					case "restore":
						return edit(action.member, { kind: "disposition", value: "parked" });
				}
			}
		}
	};

	const currentEntry = (): GoalEntry | undefined => read(false).find((entry) => entry.row.current);

	const attachFolder = async (folder: string): Promise<SidebarGoalActionResult> => {
		const entry = currentEntry();
		if (!entry) return blocked("No goal is open in this session.");
		const { row } = entry;
		const ok = await confirm(
			"Attach folder",
			`Attach ${folder} to "${row.title}". PanCode gets the same read and write access there as in its home folder.`,
			"Attach",
		);
		if (!ok) return { status: "cancelled" };
		return edit({ sessionId: row.sessionId, threadId: row.id, revision: row.revision }, { kind: "attach", folder });
	};

	const liveIn = (folder: string): string | null => {
		for (const { row, thread } of read(true)) {
			const folders = [
				...row.folders,
				...(thread.resources?.folders ?? []),
				...row.members.flatMap((meta) => (meta.cwd ? [meta.cwd] : [])),
			];
			if (!folders.some((dir) => isWithin(dir, folder))) continue;
			if (row.current || row.activeRuns > 0 || row.members.some((meta) => sessionLiveOwner(meta) !== null)) {
				return `Goal "${row.title}" is live there; finish or close it first.`;
			}
		}
		return null;
	};

	const nav: GoalNav = {
		read,
		rowsFor,
		currentEntry,
		attachFolder,
		liveIn,
		scope: "current",
		expanded: new Set(),
		shownSections: new Set(),
		run,
		dispose: () => {
			disposed = true;
			for (const entry of evidence.values()) entry.abort.abort();
			evidence.clear();
		},
	};
	return nav;
}
