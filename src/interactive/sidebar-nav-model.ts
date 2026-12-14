// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Layout-independent Sidebar C data model and contextual menu specifications.
 *
 * Projects goals, the agents tree (sessions and the worker runs each dispatched), and the Settings destination into one
 * neutral snapshot. Makes no
 * assumption about persistent rail versus on-demand drawer presentation: every surface (rail, drawer, keyboard, or menu)
 * reads the same items and dispatches the same {@link SidebarMenuAction} values.
 */
import { hostname } from "node:os";
import path from "node:path";
import { GLYPH } from "../core/glyphs.js";
import {
	runSurfaceState,
	type SurfaceState,
	sessionSurfaceState,
	type TurnSurfaceState,
} from "../core/views/surface-state.js";
import { type AgentListing, treeOrder } from "../domains/agentives/index.js";
import type { SessionMeta } from "../domains/session/contract.js";
import type { MemberRef, Thread, ThreadLinks, ThreadRow, ThreadState } from "../domains/session/thread-contract.js";
import { sanitizeCallTargetText } from "../lib/call-target/call-target.js";
import { createRedactionTally, headForRedaction, redactSecretsText } from "../lib/secrets/redact.js";
import {
	completedRunFailure,
	type DispatchBoardRow,
	dispatchStatusPresentation,
	isTerminalStatus,
} from "./dispatch-row-model.js";
import type { SettingsSectionId } from "./overlays/settings.js";
import type { RailMark } from "./theme/glyphs.js";

const SIDEBAR_INSPECT_RUN_LABEL = "Inspect run";

/** Goal verbs offered on a goal row's menu; each persists through the goal store after its confirmation. */
type SidebarGoalEdit = "rename" | "settle" | "reopen" | "park" | "archive" | "restore";
/** Evidence a goal can be linked to: a fleet plan root, a local branch, or a forge PR or issue. */
type SidebarGoalLink = "plan" | "local" | "forge";
/** Folder filter of the goal list. View-local: never a settings key, never a cwd change. */
export type SidebarGoalScope = "current" | "all";

/** The Settled and Archived groups, listed after the open threads while the rail menu shows them. */
export type SidebarGoalSectionId = "settled" | "archived";

/** Shared action union dispatched identically by keyboard paths and PanCode menus. */
export type SidebarMenuAction =
	| { kind: "inspect-run"; runId: string }
	/** Resume this exact session. */
	| { kind: "resume-thread"; sessionId: string }
	| { kind: "open-settings"; area?: SettingsSectionId }
	/** Open the goal: its current member, else its most recently active resumable member. */
	| { kind: "open-goal"; threadId: string }
	/** Expand or collapse a goal's member detail. */
	| { kind: "toggle-goal"; threadId: string }
	| { kind: "goal-filter"; scope: SidebarGoalScope }
	/** Show or hide the Settled or Archived section. */
	| { kind: "goal-section"; section: SidebarGoalSectionId }
	| { kind: "goal-edit"; member: MemberRef; edit: SidebarGoalEdit }
	/** Move this one session to another goal. */
	| { kind: "goal-move"; member: MemberRef }
	/** Start a fresh session in this goal. */
	| { kind: "goal-continue"; member: MemberRef }
	| { kind: "goal-link"; member: MemberRef; link: SidebarGoalLink }
	| { kind: "goal-unlink"; member: MemberRef; link: SidebarGoalLink }
	/** Explicitly stop one live session owner (saves and ends without deleting history). */
	| { kind: "stop-session"; sessionId: string; label: string }
	/** An agent row's verb on `address` (`session:<id>` or `worker:<runId>`), which the row shows as `name`. */
	| { kind: "agent"; op: SidebarAgentOp; address: string; name: string; cwd?: string };

type SidebarAgentOp = "message" | "focus" | "open" | "close" | "stop";

/** One PanCode-owned menu entry attached to a run row or the app rail. */
export interface SidebarMenuItem {
	id: string;
	label: string;
	enabled: boolean;
	disabledReason?: string;
	action: SidebarMenuAction;
}

/** One session of an expanded goal, already sanitized to one terminal-safe line. */
interface SidebarGoalMember {
	sessionId: string;
	label: string;
	/** Basename of the recorded workspace. */
	folder: string;
	current: boolean;
	/** Context and cost of this member only, empty when unmeasured. Windows are never summed across members. */
	usage: string;
	/** Live state when another process holds this session open. */
	liveState?: "running" | "waiting" | "idle";
	/** Host owning the live session when another process holds it. */
	liveHost?: string;
	action: SidebarMenuAction;
	menu: readonly SidebarMenuItem[];
}

/** One goal row, render-ready. The renderer never opens a store. */
export interface SidebarGoalItem {
	row: ThreadRow;
	mark: RailMark;
	/** Sanitized title. */
	label: string;
	/** Basename of the home folder, or `no folder`. */
	folder: string;
	/** The linked local branch, which the subtitle shows in place of the state word. */
	branch: string | null;
	/** Recorded folders across members; a cross-folder goal appears once with this count. */
	folderCount: number;
	/** Goal-wide progress with a known denominator, e.g. "2/4 goal steps"; null when unknown. */
	progress: string | null;
	expanded: boolean;
	/** Present only while expanded. */
	members: readonly SidebarGoalMember[];
	primaryAction: SidebarMenuAction;
	toggleAction: SidebarMenuAction;
	menu: readonly SidebarMenuItem[];
}

/**
 * One row of the agents tree: this session, a session in its creation tree, a worker run under the session that
 * dispatched it, or another session on this machine.
 */
export interface SidebarAgentItem {
	address: string;
	/** False for another session on this machine and for a worker this session does not own: listed dimmed. */
	reachable: boolean;
	/** Levels below the tree's root, for indentation. */
	depth: number;
	/** This session's own row; its mark follows this process's turn, as the current thread's does. */
	self?: true;
	/** A worker run's id; its row's menu keeps the run inspector the Fleet section had. */
	runId?: string;
	mark: RailMark;
	label: string;
	/** `folder · state` (or `folder · <task> <state>`) for a session, `role · state` for a worker. */
	subtitle: string;
	/** Absent on an informational row with no enabled primary verb. */
	primaryAction?: SidebarMenuAction;
	menu: readonly SidebarMenuItem[];
}

export interface SidebarNavSnapshot {
	currentCwd: string;
	/** Pinned current goal, then Needs you, Active, Parked; then Settled and Archived when their section is shown. */
	goals: readonly SidebarGoalItem[];
	/**
	 * One tree in reading order: this session's ancestors, this session, every session below it with each live worker
	 * run under the session that dispatched it, then runs whose session is not listed, then every other session.
	 */
	agents: readonly SidebarAgentItem[];
	/** The rail menu: the folder filter, the Settled and Archived sections, then Settings. */
	appActions: ReadonlyArray<SidebarMenuItem>;
}

/** What the agents section is built from: the mail host's listing, and whether tab control is bound. */
export interface SidebarAgentsInput {
	listings: readonly AgentListing[];
	hasTabControl: boolean;
	/** The window map's answer for an agent's address (#65): whether it has a tab or pane; null while unknown. */
	hasSurface?: (address: string) => boolean | null;
}

interface SidebarNavSnapshotInput {
	/** Canonical current session workspace path. */
	currentCwd: string;
	/** Whether PanCode's Settings overlay can open in this session. */
	settingsAvailable: boolean;
	/** Whether the Fleet Runs board supports exact run selection by run id. */
	runSelectionAvailable: boolean;
	/** Live worker runs and plans from the dispatch board store. */
	rows: ReadonlyArray<DispatchBoardRow>;
	currentSession?: SessionMeta | null;
	/**
	 * Projected goals, unfiltered, with each goal's header and links. `openIdle`: a member is open in another process
	 * and idle there by its heartbeat, so a goal with nothing else going reads idle rather than parked.
	 */
	goals?: ReadonlyArray<{
		row: ThreadRow;
		thread?: Thread;
		links?: ThreadLinks;
		openIdle?: boolean;
		liveMembers?: ReadonlyMap<string, { readonly state: "running" | "waiting" | "idle"; readonly host?: string }>;
	}>;
	agents?: SidebarAgentsInput;
	goalScope?: SidebarGoalScope;
	expandedGoals?: ReadonlySet<string>;
	shownSections?: ReadonlySet<SidebarGoalSectionId>;
	/** Per-member context and cost, empty when unmeasured. */
	memberUsage?: (sessionId: string) => string;
}

const GOAL_STATE_MARK: Readonly<Record<ThreadState, RailMark>> = {
	"Needs you": "needs",
	Active: "live",
	Parked: "parked",
	Settled: "settled",
	Archived: "archived",
};

/**
 * A goal's lead mark. Another goal is Active only while work runs in it; the current goal is Active by being open
 * here, so it reads as working only on a live run or `turn` in flight, as needs you while `turn` waits on the
 * operator, and otherwise as idle. Only the current goal's caller passes `turn`.
 */
export function goalMark(row: ThreadRow, turn: TurnSurfaceState = "idle"): RailMark {
	if (turn === "waiting" || row.state === "Needs you") return "needs";
	if (turn === "working") return "live";
	if (row.state === "Active" && row.current && row.activeRuns === 0) return "idle";
	return GOAL_STATE_MARK[row.state];
}

const MARK_WORDS: Readonly<Record<RailMark, string>> = {
	live: "working",
	needs: "needs you",
	idle: "idle",
	parked: "parked",
	settled: "settled",
	failed: "failed",
	archived: "archived",
};

/** A goal row's second line: `folder · branch`, or `folder · state` when no branch is linked. */
export function goalSubtitle(goal: SidebarGoalItem, mark: RailMark): string {
	return `${goal.folder} ${GLYPH.sep} ${goal.branch ?? MARK_WORDS[mark]}`;
}

const NO_SETTINGS_REASON = "Settings is unavailable in this session";
const NO_RUN_SELECTION_REASON = "Direct run selection is unavailable on the Fleet Runs board";

/**
 * True only when a running worker is parked on an operator-owned approval/input
 * request (never a worker's quiet `waiting` model/inter-tool phase).
 */
export function rowNeedsInput(row: Pick<DispatchBoardRow, "status" | "progress">): boolean {
	if (row.status !== "running") return false;
	if (row.progress?.awaitingApproval !== true) return false;
	const window = row.progress.approvalWindow;
	return window === undefined || (window.decider === "operator" && window.owner === undefined);
}

function runDetail(row: DispatchBoardRow, needsInput: boolean): string {
	if (needsInput) return "needs input";
	if (row.status === "running") return sanitizeCallTargetText(row.currentTool ?? row.progress?.phase ?? "running");
	if (row.status === "completed") {
		const failure = completedRunFailure(row);
		return failure === null ? "done" : sanitizeCallTargetText(failure.words);
	}
	return dispatchStatusPresentation(row.status, { compact: true }).label;
}

/** The rail's cell for each shared state (#65), so a session, a run and a tab in one state draw one mark. */
export const STATE_MARK: Readonly<Record<SurfaceState, RailMark>> = {
	idle: "idle",
	working: "live",
	waiting: "needs",
	done: "settled",
	failed: "failed",
};

/** A run row's state in the shared set, for the rail's mark and the window map alike. */
export function rowSurfaceState(row: DispatchBoardRow, needsInput = rowNeedsInput(row)): SurfaceState {
	return runSurfaceState({
		ended: isTerminalStatus(row.status),
		clean: row.status === "completed" && completedRunFailure(row) === null,
		needsInput,
	});
}

const GOAL_STATE_ORDER: Readonly<Record<ThreadState, number>> = {
	"Needs you": 0,
	Active: 1,
	Parked: 2,
	Settled: 3,
	Archived: 4,
};

const LINK_WORDS: Readonly<Record<SidebarGoalLink, string>> = {
	plan: "fleet plan",
	local: "branch",
	forge: "PR or issue",
};

function menuItem(id: string, label: string, action: SidebarMenuAction, disabledReason?: string): SidebarMenuItem {
	return { id, label, enabled: disabledReason === undefined, ...(disabledReason ? { disabledReason } : {}), action };
}

function memberRefOf(row: ThreadRow, sessionId = row.sessionId): MemberRef {
	return { sessionId, threadId: row.id, revision: row.revision };
}

function goalMenu(row: ThreadRow, links: ThreadLinks | undefined, expanded: boolean): SidebarMenuItem[] {
	const member = memberRefOf(row);
	const toggleDetails = menuItem("goal-toggle-details", expanded ? "Hide details" : "Show details", {
		kind: "toggle-goal",
		threadId: row.id,
	});
	const edit = (edit: SidebarGoalEdit, label: string, blocked?: string) =>
		menuItem(`goal-${edit}`, label, { kind: "goal-edit", member, edit }, blocked);
	if (row.state === "Archived") return [toggleDetails, edit("restore", "Restore")];
	const busy =
		row.state === "Needs you"
			? "Answer the waiting request first"
			: row.activeRuns > 0
				? "Wait for the goal's live work to finish"
				: undefined;
	const items = [toggleDetails, edit("rename", `Rename${GLYPH.ellipsis}`)];
	if (row.state === "Settled") items.push(edit("reopen", "Reopen"));
	else {
		items.push(menuItem("goal-continue", "Continue in new session", { kind: "goal-continue", member }));
		if (row.state !== "Parked" && !row.current) items.push(edit("park", "Park"));
		items.push(edit("settle", `Settle${GLYPH.ellipsis}`, busy));
	}
	items.push(edit("archive", `Archive${GLYPH.ellipsis}`, busy));
	for (const link of ["plan", "local", "forge"] as const) {
		items.push(
			links?.[link]
				? menuItem(`goal-unlink-${link}`, `Unlink ${LINK_WORDS[link]}`, { kind: "goal-unlink", member, link })
				: menuItem(`goal-link-${link}`, `Link ${LINK_WORDS[link]}${GLYPH.ellipsis}`, { kind: "goal-link", member, link }),
		);
	}
	return items;
}

function goalMembers(
	row: ThreadRow,
	currentId: string | null,
	usage?: (id: string) => string,
	liveMembers?: ReadonlyMap<string, { readonly state: "running" | "waiting" | "idle"; readonly host?: string }>,
): SidebarGoalMember[] {
	return row.members.map((meta) => {
		const action: SidebarMenuAction = { kind: "resume-thread", sessionId: meta.id };
		const current = meta.id === currentId;
		const live = !current ? liveMembers?.get(meta.id) : undefined;
		const label =
			sanitizeCallTargetText(meta.name ?? "") ||
			sanitizeCallTargetText(meta.firstMessagePreview ?? "") ||
			meta.id.slice(0, 8);
		const folderBase = sanitizeCallTargetText(meta.cwd ? path.basename(meta.cwd) : "") || "no folder";
		const safeHost = live?.host !== undefined && live.host !== hostname() ? sanitizeCallTargetText(live.host) : "";
		const hostTag = safeHost.length > 0 ? `@${safeHost}` : "";
		const folder = live !== undefined ? `${folderBase} (${live.state}${hostTag})` : folderBase;
		return {
			sessionId: meta.id,
			label,
			folder,
			current,
			usage: usage?.(meta.id) ?? "",
			...(live !== undefined ? { liveState: live.state, ...(live.host ? { liveHost: live.host } : {}) } : {}),
			action,
			menu: [
				menuItem(
					"resume",
					"Resume",
					action,
					current ? "This session is already open" : live !== undefined ? "Live session (stop first)" : undefined,
				),
				...(live !== undefined
					? [menuItem("stop-session", "Stop session", { kind: "stop-session", sessionId: meta.id, label })]
					: []),
				menuItem("goal-move", `Move to another goal${GLYPH.ellipsis}`, {
					kind: "goal-move",
					member: memberRefOf(row, meta.id),
				}),
			],
		};
	});
}

const GOAL_SECTION_ORDER: Readonly<Record<SidebarGoalSectionId, number>> = {
	settled: 1,
	archived: 2,
};

/** Every open thread is listed, implicit ones included; only Settled and Archived collapse (maintainer, 2026-12-09). */
function goalSectionOf(row: ThreadRow): SidebarGoalSectionId | undefined {
	if (row.state === "Settled") return "settled";
	if (row.state === "Archived") return "archived";
	return undefined;
}

function buildGoals(input: SidebarNavSnapshotInput): { goals: SidebarGoalItem[]; railMenu: SidebarMenuItem[] } {
	const scope = input.goalScope ?? "current";
	const currentId = input.currentSession?.id ?? null;
	const visible = (input.goals ?? []).filter(
		({ row }) => scope === "all" || row.current || row.folders.includes(input.currentCwd),
	);
	const shown = input.shownSections ?? new Set<SidebarGoalSectionId>();
	const counts: Record<SidebarGoalSectionId, number> = { settled: 0, archived: 0 };
	const classified: Array<{
		row: ThreadRow;
		links: ThreadLinks | undefined;
		section: SidebarGoalSectionId | undefined;
		openIdle: boolean;
		liveMembers:
			| ReadonlyMap<string, { readonly state: "running" | "waiting" | "idle"; readonly host?: string }>
			| undefined;
	}> = [];
	for (const entry of visible) {
		const section = goalSectionOf(entry.row);
		if (section !== undefined) {
			counts[section] += 1;
			if (!entry.row.current && !shown.has(section)) continue;
		}
		classified.push({
			row: entry.row,
			links: entry.links ?? entry.thread?.links,
			section,
			openIdle: entry.openIdle === true,
			liveMembers: entry.liveMembers,
		});
	}
	const goals = classified
		.sort(
			(a, b) =>
				Number(b.row.current) - Number(a.row.current) ||
				(a.section ? GOAL_SECTION_ORDER[a.section] : 0) - (b.section ? GOAL_SECTION_ORDER[b.section] : 0) ||
				GOAL_STATE_ORDER[a.row.state] - GOAL_STATE_ORDER[b.row.state],
		)
		.map(({ row, links, openIdle, liveMembers }): SidebarGoalItem => {
			const expanded = input.expandedGoals?.has(row.id) === true;
			return {
				row,
				mark: openIdle && row.state === "Parked" ? "idle" : goalMark(row),
				label: sanitizeCallTargetText(row.title) || "Untitled goal",
				folder: sanitizeCallTargetText(row.folders[0] ? path.basename(row.folders[0]) : "") || "no folder",
				branch: sanitizeCallTargetText(links?.local?.branch ?? "") || null,
				folderCount: row.folders.length,
				progress: row.steps && row.steps.total > 0 ? `${row.steps.done}/${row.steps.total} goal steps` : null,
				expanded,
				members: expanded ? goalMembers(row, currentId, input.memberUsage, liveMembers) : [],
				primaryAction: { kind: "open-goal", threadId: row.id },
				toggleAction: { kind: "toggle-goal", threadId: row.id },
				menu: goalMenu(row, links, expanded),
			};
		});
	const folder = `${sanitizeCallTargetText(path.basename(input.currentCwd) || input.currentCwd)}/`;
	const railMenu = [
		scope === "all"
			? menuItem("goal-filter", `Show only ${folder}`, { kind: "goal-filter", scope: "current" })
			: menuItem("goal-filter", "Show all folders", { kind: "goal-filter", scope: "all" }),
	];
	for (const section of ["settled", "archived"] as const) {
		if (counts[section] === 0) continue;
		const verb = shown.has(section) ? "Hide" : "Show";
		railMenu.push(
			menuItem(`goal-section-${section}`, `${verb} ${section} (${counts[section]})`, { kind: "goal-section", section }),
		);
	}
	return { goals, railMenu };
}

/** Input order of the tree's nodes, which `treeOrder` keeps among siblings and roots: creator, team, workers, others. */
const AGENT_ORDER: Readonly<Record<AgentListing["relation"], number>> = {
	creator: 0,
	child: 1,
	team: 2,
	worker: 3,
	foreign: 4,
};

/** A session's mark from its heartbeat's activity; one that publishes none, such as a headless run, is working. */
function agentMark(state: AgentListing["state"]): RailMark {
	return STATE_MARK[sessionSurfaceState(state)];
}

const AGENT_PREVIEW_MAX_CHARS = 80;
const NOT_OWNED = "not owned";
const NO_TAB = "no tab is open";

/** Message, then tab verbs when tab control is bound, then optional Stop session, then extras. */
function agentMenu(
	address: string,
	name: string,
	cwd: string | undefined,
	hasTabControl: boolean,
	off: Partial<Record<SidebarAgentOp, string | undefined>>,
	extra: readonly SidebarMenuItem[] = [],
	includeStopSession = false,
): SidebarMenuItem[] {
	const item = (op: SidebarAgentOp, label: string) =>
		menuItem(`agent-${op}`, label, { kind: "agent", op, address, name, ...(cwd ? { cwd } : {}) }, off[op]);
	return [
		item("message", `Message${GLYPH.ellipsis}`),
		...(hasTabControl ? [item("focus", "Focus tab"), item("open", "Open tab"), item("close", "Close")] : []),
		...(includeStopSession ? [item("stop", "Stop session")] : []),
		...extra,
	];
}

function redactedPreview(preview: string | null | undefined): string {
	if (!preview) return "";
	return sanitizeCallTargetText(
		redactSecretsText(headForRedaction(preview, AGENT_PREVIEW_MAX_CHARS), createRedactionTally()),
	);
}

type AgentNode = { item: Omit<SidebarAgentItem, "depth">; parent: string | undefined };

/** A listed session's row. An ended one's name and folder come from its goal membership, since its heartbeat is gone. */
function sessionNode(
	listing: AgentListing,
	members: ReadonlyMap<string, { meta: SessionMeta; title: string }>,
	hasTabControl: boolean,
	selfAddress: string | undefined,
	noTab: string | undefined,
): AgentNode {
	const id = listing.address.slice(listing.address.indexOf(":") + 1);
	const member = members.get(id);
	const ended = listing.state === "ended";
	const mark = agentMark(listing.state);
	const cwd = listing.cwd ?? member?.meta.cwd ?? "";
	const label =
		sanitizeCallTargetText(listing.name ?? "") ||
		sanitizeCallTargetText(member?.meta.name ?? "") ||
		member?.title ||
		redactedPreview(member?.meta.firstMessagePreview) ||
		id.slice(0, 8);
	const safeHost =
		!ended && listing.host !== undefined && listing.host !== hostname() ? sanitizeCallTargetText(listing.host) : "";
	const hostTag = safeHost.length > 0 ? `@${safeHost}` : "";
	const word = listing.task
		? `${sanitizeCallTargetText(listing.task.id)} ${listing.task.state}`
		: ended
			? "ended"
			: listing.orphaned === true
				? mark === "idle"
					? "orphaned"
					: `orphaned ${GLYPH.sep} ${MARK_WORDS[mark]}`
				: MARK_WORDS[mark];
	const cwdOpt = cwd || undefined;
	const off = ended ? "ended" : undefined;
	// Enter goes to the session's tab; one the map shows has none opens one instead of failing to find it.
	const primaryOp = hasTabControl ? (ended || noTab !== undefined ? "open" : "focus") : ended ? null : "message";
	const primaryAction: SidebarMenuAction | undefined =
		primaryOp !== null
			? { kind: "agent", op: primaryOp, address: listing.address, name: label, ...(cwdOpt ? { cwd: cwdOpt } : {}) }
			: undefined;
	return {
		parent: listing.createdBy ?? (listing.relation === "child" ? selfAddress : undefined),
		item: {
			address: listing.address,
			reachable: listing.reachable && listing.relation !== "foreign",
			mark,
			label,
			subtitle: `${sanitizeCallTargetText(path.basename(cwd)) || "no folder"} ${GLYPH.sep} ${word}${hostTag}`,
			...(primaryAction !== undefined ? { primaryAction } : {}),
			// The operator can focus, message, close tab view, or explicitly stop any live session from the rail.
			menu: agentMenu(
				listing.address,
				label,
				cwdOpt,
				hasTabControl,
				{ message: off, focus: off ?? noTab, close: off ?? noTab, stop: off },
				[],
				!ended,
			),
		},
	};
}

/** A live worker run or plan under the session that dispatched it; its menu keeps the Fleet section's inspector. */
function runNode(
	row: DispatchBoardRow,
	input: SidebarNavSnapshotInput,
	hasTabControl: boolean,
	currentId: string | undefined,
	noTab: string | undefined,
): AgentNode {
	const needsInput = rowNeedsInput(row);
	const label =
		sanitizeCallTargetText(row.plan?.name ?? row.taskSummary ?? row.phase?.stepId ?? "") ||
		sanitizeCallTargetText(row.agentId) ||
		"Untitled task";
	const address = `worker:${row.runId}`;
	const sessionId = row.sessionId ?? row.plan?.sessionId ?? null;
	const mine = currentId !== undefined && sessionId === currentId && row.foreign !== true;
	const inspect = menuItem(
		"inspect-run",
		SIDEBAR_INSPECT_RUN_LABEL,
		{ kind: "inspect-run", runId: row.runId },
		input.runSelectionAvailable ? undefined : NO_RUN_SELECTION_REASON,
	);
	const item: Omit<SidebarAgentItem, "depth"> = {
		address,
		reachable: mine,
		runId: row.runId,
		mark: STATE_MARK[rowSurfaceState(row, needsInput)],
		label,
		subtitle: `${sanitizeCallTargetText(row.agentId) || "worker"} ${GLYPH.sep} ${runDetail(row, needsInput)}`,
		// A plan stands for many workers: it has no tab or channel of its own, only its inspector.
		...(row.plan
			? { primaryAction: inspect.action, menu: [inspect] }
			: {
					primaryAction: hasTabControl ? { kind: "agent", op: "open", address, name: label } : inspect.action,
					menu: agentMenu(
						address,
						label,
						undefined,
						hasTabControl,
						{
							message: !mine ? NOT_OWNED : row.status === "running" ? undefined : "not running",
							focus: noTab,
							close: mine ? noTab : NOT_OWNED,
						},
						[inspect],
					),
				}),
	};
	return {
		item,
		parent: sessionId && !(row.foreign === true && sessionId === currentId) ? `session:${sessionId}` : undefined,
	};
}

/**
 * The agents tree: this session's ancestors, this session, every session below it, each worker run under the session
 * that dispatched it, runs whose session is not listed, then every other session on this machine (see only), nested
 * where its own creator is listed.
 */
function buildAgents(input: SidebarNavSnapshotInput): SidebarAgentItem[] {
	const hasTabControl = input.agents?.hasTabControl === true;
	const currentId = input.currentSession?.id;
	const selfAddress = currentId === undefined ? undefined : `session:${currentId}`;
	const members = new Map<string, { meta: SessionMeta; title: string }>();
	for (const { row } of input.goals ?? []) {
		const title = row.title !== "Untitled goal" ? sanitizeCallTargetText(row.title) : "";
		for (const meta of row.members) {
			const memberTitle = row.members.length === 1 || row.id === `t_${meta.id}` ? title : "";
			members.set(meta.id, { meta, title: memberTitle });
		}
	}
	const listings = (input.agents?.listings ?? [])
		.filter((listing) => listing.address !== selfAddress)
		.sort((a, b) => AGENT_ORDER[a.relation] - AGENT_ORDER[b.relation]);
	// The window map says which agents have a tab, so the rail offers only the tab verbs that can work (#65).
	const noTab = (address: string): string | undefined =>
		input.agents?.hasSurface?.(address) === false ? NO_TAB : undefined;
	const toNode = (listing: AgentListing) =>
		sessionNode(listing, members, hasTabControl, selfAddress, noTab(listing.address));
	const nodes: AgentNode[] = listings.filter((listing) => listing.relation === "creator").map(toNode);
	const others = listings.filter((listing) => listing.relation !== "creator").map(toNode);
	const runs = input.rows
		.filter((row) => !isTerminalStatus(row.status))
		.map((row) => runNode(row, input, hasTabControl, currentId, noTab(`worker:${row.runId}`)));
	const creator = nodes[0]?.item.address;
	const below = others.some((n) => n.parent === selfAddress) || runs.some((n) => n.parent === selfAddress);
	if (selfAddress !== undefined && (creator !== undefined || below)) {
		const meta = input.currentSession;
		const title = (input.goals ?? []).find(({ row }) => row.current)?.row.title;
		const label =
			sanitizeCallTargetText(meta?.name ?? "") ||
			(title !== undefined && title !== "Untitled goal" ? sanitizeCallTargetText(title) : "") ||
			redactedPreview(meta?.firstMessagePreview) ||
			"this session";
		const folder = sanitizeCallTargetText(meta?.cwd ? path.basename(meta.cwd) : "") || "no folder";
		nodes.push({
			parent: creator,
			item: {
				address: selfAddress,
				reachable: true,
				self: true,
				mark: "idle",
				label,
				subtitle: `${folder} ${GLYPH.sep} this session`,
				...(hasTabControl
					? { primaryAction: { kind: "agent" as const, op: "focus" as const, address: selfAddress, name: label } }
					: {}),
				menu: [],
			},
		});
	}
	nodes.push(...others.filter((n) => n.item.reachable), ...runs, ...others.filter((n) => !n.item.reachable));
	return treeOrder(
		nodes,
		(node) => node.item.address,
		(node) => node.parent,
	).map(({ node, depth }) => ({ ...node.item, depth }));
}

/** Build a pure, layout-independent goals/agents/Settings snapshot for Sidebar C surfaces. */
export function buildSidebarNavSnapshot(input: SidebarNavSnapshotInput): SidebarNavSnapshot {
	const { goals, railMenu } = buildGoals(input);
	return {
		currentCwd: input.currentCwd,
		goals,
		agents: buildAgents(input),
		appActions: [
			...railMenu,
			menuItem(
				"open-settings",
				`Settings${GLYPH.ellipsis}`,
				{ kind: "open-settings" },
				input.settingsAvailable ? undefined : NO_SETTINGS_REASON,
			),
		],
	};
}
