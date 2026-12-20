// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { AgentCapabilities } from "../../contracts/capabilities.js";
import type { SessionTelemetry } from "../../contracts/session-telemetry.js";
import type { SessionSnapshot, TimelineItem } from "../../contracts/sessions.js";

/**
 * The right-hand pane is one Session column: everything about the open chat as calm sections, read
 * top to bottom. A section with more to say opens a drill-in with a way back. There are no tabs; the
 * transcript and the composer are where things are done, the pane is where they are reported.
 */
export const PANE_VIEWS = [
	{ id: "session", label: "Session", icon: "sessions" },
	{ id: "context", label: "Context window", icon: "layers" },
	{ id: "usage", label: "Usage and quota", icon: "usage" },
	{ id: "timeline", label: "Timeline", icon: "clock" },
	{ id: "boardViews", label: "Board", icon: "overview" },
	{ id: "board", label: "Tasks and decisions", icon: "listChecks" },
	{ id: "artifacts", label: "Artifacts", icon: "artifacts" },
	{ id: "changes", label: "Changes", icon: "fileDiff" },
	{ id: "branches", label: "Session tree", icon: "branch" },
	{ id: "agents", label: "Fleet workers", icon: "fleet" },
	{ id: "handoff", label: "Hand off to a new session", icon: "branch" },
	{ id: "extensions", label: "Extensions", icon: "toolchain" },
] as const;

export type PaneView = (typeof PANE_VIEWS)[number]["id"];

export const ROOT_VIEW: PaneView = "session";

export function isPaneView(value: unknown): value is PaneView {
	return PANE_VIEWS.some((view) => view.id === value);
}

export function paneViewLabel(view: PaneView): string {
	return PANE_VIEWS.find((entry) => entry.id === view)?.label ?? "Session";
}

/** A view's name in the pane: the root takes the caller's wording, and artifacts are the task's files. */
export function paneTitle(view: PaneView, rootTitle: string): string {
	return view === ROOT_VIEW ? rootTitle : view === "artifacts" ? "Session files" : paneViewLabel(view);
}

/**
 * The slice of a session the pane reads. Text deltas leave it unchanged through query structural
 * sharing, so a streaming answer does not re-render the pane.
 */
export interface PaneSession {
	readonly id: string;
	readonly state: SessionSnapshot["state"];
	readonly turns: SessionSnapshot["turns"];
	readonly fleet: SessionSnapshot["fleet"];
	readonly telemetry: Omit<SessionTelemetry, "readouts"> | undefined;
	readonly contextWork: SessionSnapshot["contextWork"];
	readonly health: SessionSnapshot["health"];
	readonly timelineTruncated: boolean;
	/** Tool calls in the order they were made. */
	readonly tools: readonly TimelineItem[];
	readonly notices: readonly TimelineItem[];
}

/**
 * The pane lists changed files and the paths tools touched. A call that edits or names a path can
 * matter to it; a shell command that only streams output cannot, so its updates leave the pane alone.
 */
const readsPane = (item: TimelineItem): boolean =>
	item.kind === "tool" && (item.toolKind === "edit" || (item.locations?.length ?? 0) > 0);

const paneItemsCache = new WeakMap<SessionSnapshot["timeline"], Pick<PaneSession, "tools" | "notices">>();

function paneItems(timeline: SessionSnapshot["timeline"]): Pick<PaneSession, "tools" | "notices"> {
	const cached = paneItemsCache.get(timeline);
	if (cached !== undefined) return cached;
	const tools: TimelineItem[] = [];
	const notices: TimelineItem[] = [];
	for (const item of timeline) {
		if (readsPane(item)) tools.push(item);
		else if (item.kind === "notice") notices.push(item);
	}
	const result = { tools, notices };
	paneItemsCache.set(timeline, result);
	return result;
}

function paneTelemetry(telemetry: SessionSnapshot["telemetry"]): PaneSession["telemetry"] {
	if (telemetry === undefined) return undefined;
	const { readouts: _readouts, ...rest } = telemetry;
	return rest;
}

export function selectPaneSession(session: SessionSnapshot): PaneSession {
	const { tools, notices } = paneItems(session.timeline);
	return {
		id: session.id,
		state: session.state,
		turns: session.turns,
		fleet: session.fleet,
		telemetry: paneTelemetry(session.telemetry),
		contextWork: session.contextWork,
		health: session.health,
		timelineTruncated: session.timelineTruncated,
		tools,
		notices,
	};
}

export const PANE_GROUPS: readonly { label: string; views: readonly PaneView[] }[] = [
	{ label: "Overview", views: ["session"] },
	{ label: "Work", views: ["changes", "boardViews", "board", "agents"] },
	{ label: "Resources", views: ["artifacts", "context", "usage", "timeline", "extensions"] },
	{ label: "Continue", views: ["branches", "handoff"] },
];

export const PANE_DESCRIPTIONS: Record<PaneView, string> = {
	session: "Status, progress and the facts behind this session.",
	changes: "Edits and file paths reported by this conversation's tools.",
	boardViews: "Data, charts and model runs, as the terminal's board shows them.",
	board: "Your checklist, PanCode's plan and recorded decisions.",
	agents: "Worker activity and results linked to this session.",
	artifacts: "Saved artifacts exposed by this session's connection.",
	context: "Recorded window use, instructions and context management.",
	usage: "This session's accounting and reported provider limits.",
	timeline: "Every call, turn, tool and setting this session's journal recorded, newest first.",
	branches: "Choose where the next request continues, or fork a conversation.",
	handoff: "Review a handoff before starting a new conversation.",
	extensions: "Tools and hooks loaded by this session.",
};

export function paneGate(
	view: PaneView,
	sessionOpen: boolean,
	capabilities: AgentCapabilities | undefined,
): "ready" | "checking" | "closed" | "unsupported" {
	// Recorded accounting is readable without an open agent.
	if (view === "usage" && !sessionOpen) return "ready";
	const required = {
		context: "context",
		usage: "telemetry",
		board: "board",
		artifacts: "artifacts",
		branches: "branches",
		handoff: "handoff",
		extensions: "extensions",
	} as const;
	if (!(view in required)) return "ready";
	if (!sessionOpen) return "closed";
	if (!capabilities) return "checking";
	return capabilities[required[view as keyof typeof required]] ? "ready" : "unsupported";
}

/** ACP tool kinds that only look: a turn whose calls were all of these left the workspace as it was. */
const LOOKING_KINDS: ReadonlySet<string> = new Set(["read", "search", "think", "fetch", "switch_mode"]);

/**
 * Whether a call may have changed files: an edit, a deletion, a move, a command, an MCP or extension tool. The
 * terminal's board makes the same test to rerun its shown view after a turn.
 */
export function mayChangeFiles(item: Pick<TimelineItem, "kind" | "toolKind">): boolean {
	return item.kind === "tool" && !LOOKING_KINDS.has(item.toolKind ?? "other");
}

/** How many settled turns ran a call that may have changed files; a turn view reruns when this moves. */
export function boardTurnEpoch(session: Pick<SessionSnapshot, "turns" | "timeline">): number {
	const acted = new Set<string>();
	for (const item of session.timeline) if (mayChangeFiles(item)) acted.add(item.turnId);
	return session.turns.filter((turn) => turn.status !== "running" && acted.has(turn.id)).length;
}
