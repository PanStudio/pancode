// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * PanCode-owned vocabulary for the pane layer.
 *
 * Nothing in this file names a herdr wire shape. `socket-client.ts` is the only
 * module that reads the newline-delimited JSON coming off the socket, and it
 * maps every response into the types declared here before anything else in the
 * process sees it. That keeps the blast radius of a herdr protocol bump inside
 * one file and keeps `npm run lint`'s boundary check honest about what the mux
 * domain exports to the rest of PanCode.
 */

/** Locates one pane inside a herdr session. */
export interface MuxPaneRef {
	paneId: string;
	tabId: string;
	workspaceId: string;
}

/**
 * Semantic agent state as the pane layer reports and reads it.
 *
 * `done` and `unknown` only ever arrive from the server; PanCode reports the three
 * states in {@link MuxReportableAgentState}.
 */
export type MuxAgentState = "idle" | "working" | "blocked" | "done" | "unknown";

/** The subset of {@link MuxAgentState} PanCode is allowed to assert about a pane. */
export type MuxReportableAgentState = "idle" | "working" | "blocked";

/** One pane, projected from the server's pane record. */
export interface MuxPane {
	paneId: string;
	tabId: string;
	workspaceId: string;
	focused: boolean;
	agentState: MuxAgentState;
	revision: number;
	label: string | null;
	title: string | null;
	cwd: string | null;
	agent: string | null;
	tokens: Readonly<Record<string, string>>;
}

/** One tab, projected from the server's tab record. */
export interface MuxTab {
	tabId: string;
	workspaceId: string;
	number: number;
	label: string;
	focused: boolean;
	paneCount: number;
	agentState: MuxAgentState;
}

/** One workspace, projected from the server's workspace record. */
export interface MuxWorkspace {
	workspaceId: string;
	label: string;
	focused: boolean;
	paneCount: number;
	agentState: MuxAgentState;
}

/** Which slice of a pane's terminal a read returns. */
export type MuxReadSource = "visible" | "recent" | "recent_unwrapped";

/** One read of a pane's terminal text. */
export interface MuxPaneRead {
	paneId: string;
	text: string;
	/** True when the server cut the text to its own limit. */
	truncated: boolean;
}

/** Identity and capability facts recorded from the `ping` handshake. */
export interface MuxServerInfo {
	version: string;
	protocol: number;
}

/**
 * Bootstrap state. The documented herdr pattern is to take one snapshot and
 * then trust the event stream, so the client refetches this after every
 * reconnect rather than trying to replay missed events.
 */
export interface MuxSnapshot {
	server: MuxServerInfo;
	focusedPaneId: string | null;
	focusedTabId: string | null;
	focusedWorkspaceId: string | null;
	panes: ReadonlyArray<MuxPane>;
	tabs: ReadonlyArray<MuxTab>;
}

/** Lifecycle event kinds the pane layer can subscribe to. */
export type MuxEventKind = "pane.closed" | "pane.exited" | "pane.moved" | "layout.updated";

/**
 * One pushed lifecycle event. A discriminated union because the payloads
 * differ: pane leave events carry the pane, a move carries the previous and
 * replacement pane identity herdr reports, and a layout update carries the
 * whole tab geometry so a consumer does not have to turn around and fetch what
 * the push already said.
 */
export type MuxEvent =
	| { kind: "pane.closed" | "pane.exited"; paneId: string; workspaceId: string }
	| { kind: "pane.moved"; paneId: string; previousPaneId: string; tabId: string; workspaceId: string }
	| { kind: "layout.updated"; geometry: MuxTabGeometry };

/** One rectangle in terminal cells, as herdr's layout snapshots report them. */
export interface MuxRect {
	x: number;
	y: number;
	width: number;
	height: number;
}

/**
 * Cell-precise geometry of one tab: the outer area, every pane's rect, and
 * every split with its live ratio. This is what dock sizing converges on.
 */
export interface MuxTabGeometry {
	workspaceId: string;
	tabId: string;
	zoomed: boolean;
	area: MuxRect;
	focusedPaneId: string | null;
	panes: ReadonlyArray<{ paneId: string; focused: boolean; rect: MuxRect }>;
	splits: ReadonlyArray<{ direction: "right" | "down"; ratio: number; rect: MuxRect }>;
}

/**
 * One node of a portable tab layout tree, as `layout.export` describes it.
 * Split ratio is the share of the axis the `first` child keeps.
 */
export type MuxLayoutNode =
	| { type: "pane"; paneId: string | null; label: string | null }
	| { type: "split"; direction: "right" | "down"; ratio: number; first: MuxLayoutNode; second: MuxLayoutNode };

/** A whole tab's portable layout tree. */
export interface MuxLayoutTree {
	workspaceId: string;
	tabId: string;
	zoomed: boolean;
	focusedPaneId: string | null;
	root: MuxLayoutNode;
}

/** Where PanCode's own pane lives, read from the herdr environment. */
export interface MuxSelfLocation {
	workspaceId: string | null;
	tabId: string | null;
	paneId: string | null;
}

/**
 * Typed failure classes. `unknown` carries the server's own code through
 * untouched so a herdr version that grows a new code is legible in logs
 * without a PanCode release.
 */
type MuxErrorKind =
	| "not_found"
	| "invalid_params"
	| "agent_blocked"
	| "feature_disabled"
	| "agent_prompt_stalled"
	| "timeout"
	/** The caller's own abort signal ended the request; nothing is wrong with the host. */
	| "aborted"
	| "transport"
	| "protocol"
	| "unknown";

/** Every failure the mux domain raises. */
export class MuxError extends Error {
	readonly kind: MuxErrorKind;
	/** The server's raw error code, when the failure came back over the wire. */
	readonly wireCode: string | null;
	readonly method: string | null;
	/** True when the failure happened before a connection opened or any request bytes were written. */
	readonly beforeSend: boolean;

	constructor(
		kind: MuxErrorKind,
		message: string,
		options: { wireCode?: string; method?: string; beforeSend?: boolean } = {},
	) {
		super(message);
		this.name = "MuxError";
		this.kind = kind;
		this.wireCode = options.wireCode ?? null;
		this.method = options.method ?? null;
		this.beforeSend = options.beforeSend === true;
	}
}

/** A request that never got a response line inside its budget. */
export class MuxRequestTimeout extends MuxError {
	readonly timeoutMs: number;

	constructor(method: string, timeoutMs: number) {
		super("timeout", `mux request ${method} timed out after ${timeoutMs}ms`, { method });
		this.name = "MuxRequestTimeout";
		this.timeoutMs = timeoutMs;
	}
}

/**
 * Codes herdr returns today that mean the same thing as one of our kinds.
 * Anything absent falls through the suffix and prefix rules in
 * {@link muxErrorKind}, and anything those miss stays `unknown`.
 */
const ERROR_KIND_BY_WIRE_CODE: Readonly<Record<string, MuxErrorKind>> = {
	agent_blocked: "agent_blocked",
	agent_prompt_stalled: "agent_prompt_stalled",
	feature_disabled: "feature_disabled",
	invalid_params: "invalid_params",
	invalid_request: "invalid_params",
	not_found: "not_found",
};

/** Classify one server error code into a PanCode failure kind. */
export function muxErrorKind(wireCode: string): MuxErrorKind {
	const mapped = ERROR_KIND_BY_WIRE_CODE[wireCode];
	if (mapped) return mapped;
	if (wireCode.endsWith("_not_found")) return "not_found";
	if (wireCode.startsWith("invalid_")) return "invalid_params";
	return "unknown";
}

/** Diagnostic sink. The mux never throws at its callers, so this is how failures surface. */
export type MuxLog = (level: "debug" | "info" | "warning", message: string) => void;

/** What PanCode reports about its own hosting pane (SA-3). */
export interface MuxSelfReport {
	state: MuxReportableAgentState;
	/** Short human line herdr may show beside the state. */
	message?: string;
	/** Presentation tokens; a null value clears that token. */
	tokens?: Readonly<Record<string, string | null>>;
	/** Per-state sidebar label overrides, e.g. `{ blocked: "needs approval" }`. */
	stateLabels?: Readonly<Record<string, string>>;
	/** Expiry for this report's tokens, 1..86400000 ms. */
	ttlMs?: number;
}

/**
 * Why PanCode created a pane. `files` is the dedicated full-window files tab,
 * `extension` is the host-rendered extension viewer; everything else (presets,
 * operator argv, peers) is `utility`. The purpose doubles as the pane's `role`
 * metadata token so a restarted session can adopt surviving viewer panes and
 * reap only parked docks and files tabs from dead PanCode processes.
 */
export type MuxPanePurpose = "files" | "utility" | "extension";

/** High-level pane category reported by `panes list`. */
export type MuxPaneKind = "view" | "command" | "peer" | "utility";

/** Where a newly opened pane is placed. */
export const PANE_PLACEMENTS = ["beside", "below", "background", "tab"] as const;
export type MuxPanePlacement = (typeof PANE_PLACEMENTS)[number];

/** Whole-tab arrangements applied by `panes arrange`. */
export const PANE_LAYOUTS = ["columns", "rows", "grid", "main-left", "main-top"] as const;
export type MuxTabLayout = (typeof PANE_LAYOUTS)[number];

/** Why a requested pane share was capped when placing or resizing a pane. */
export type PanesShareCapReason = "anchor-floor" | "dock-column" | "dock-max";

/** Pane ref returned by `openUtilityPane`, carrying any applied share or stack fallback. */
export interface MuxOpenedPaneRef extends MuxPaneRef {
	share?: number;
	shareCapped?: boolean;
	shareCapReason?: PanesShareCapReason;
	stacked?: boolean;
}

/** Plain refusal when a background pane is requested in a session without an anchor PanCode pane. */
export const NO_ANCHOR_BACKGROUND_REFUSAL = "cannot open a background pane without an anchor PanCode pane";

export type MuxResizePaneResult =
	| { ok: true; share: number; capped?: boolean; capReason?: PanesShareCapReason }
	| { ok: false; reason?: string };

export type MuxWakePaneResult =
	| { ok: true; ref: MuxPaneRef; share?: number; capped?: boolean; capReason?: PanesShareCapReason; stacked?: boolean }
	| { ok: false };

/** One tab PanCode created and therefore owns. */
export interface MuxOwnedTab {
	tabId: string;
	workspaceId: string;
	name: string;
	/** True for PanCode's dedicated full-window files tab: never renamed or split by unrelated panes. */
	managedFiles?: boolean;
}

/** Find an owned tab by name (exact case first, then case-insensitive). */
export function findOwnedTabByName(tabs: Iterable<MuxOwnedTab>, name: string): MuxOwnedTab | null {
	const trimmed = name.trim();
	if (trimmed.length === 0) return null;
	const lower = trimmed.toLowerCase();
	let insensitive: MuxOwnedTab | null = null;
	for (const tab of tabs) {
		if (tab.name === trimmed) return tab;
		if (insensitive === null && tab.name.toLowerCase() === lower) insensitive = tab;
	}
	return insensitive;
}

/** One pane PanCode created and therefore may act on. */
export interface MuxPaneRecord {
	ref: MuxPaneRef;
	purpose: MuxPanePurpose;
	/** Unique PanCode-owned name for addressing this pane. */
	name?: string;
	kind?: MuxPaneKind;
	label: string;
	openedAt: number;
	/** Opaque identity of a dock viewer's files, retained across restart adoption. */
	dockKey?: string;
	/**
	 * True when the record was adopted from a snapshot at boot rather than
	 * created in this process, so a resumed session reuses the pane it found
	 * instead of opening a second one.
	 */
	adopted?: boolean;
}
