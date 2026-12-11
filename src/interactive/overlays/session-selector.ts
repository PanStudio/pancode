// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { basename } from "node:path";
import { tierPolicy } from "../../core/presentation-tier.js";
import type { SessionContract, SessionListing, SessionMeta, UnreadableSession } from "../../domains/session/index.js";
import type { ThreadRow, ThreadState } from "../../domains/session/thread-contract.js";
import type { TuiMouseEvent, TuiMouseEventResult } from "../../engine/tui.js";
import {
	fuzzyMatch,
	getKeybindings,
	Input,
	matchesKey,
	type OverlayHandle,
	type SelectItem,
	SelectList,
	Text,
	type TUI,
	truncateToWidth,
} from "../../engine/tui.js";
import { sanitizeCallTargetText } from "../../lib/call-target/call-target.js";
import { liveSessionOwner } from "../../lib/heartbeat/live-owner.js";
import { backOutOneLayer, type EscapeLayers, escapeHintEntry } from "../escape-layers.js";
import { relative } from "../format-time.js";
import {
	buildResponsiveHint,
	centeredWindow,
	DEFAULT_SELECT_THEME,
	FILTER_HINT,
	FocusBox,
	showPancodeOverlayFrame,
} from "../overlay-frame.js";
import { goalMemberToOpen } from "../sidebar-goals.js";
import { emptyState, type Fact, factRows, GLYPH, pancodeTheme, positionRow, selectionRow } from "../theme/index.js";
import { filterPickerEntries, type PickerSessionEntry } from "./session-selector-search.js";

const SESSION_OVERLAY_WIDTH = 110;
/** Sessions a page shows while each takes two rows (standard, detailed) or one (compact). */
const VISIBLE_ROWS = 6;
const COMPACT_VISIBLE_ROWS = 12;
/** The selection's fact rows at detailed: id, folder, open state. */
const DETAIL_FACT_ROWS = 3;
const SESSION_ESCAPE_GRACE_MS = 75;
const ESC = String.fromCharCode(27);

/**
 * A session row: the label the list selects by, when it last moved, the strip under it, the one-row status the
 * compact tier shows for the selection, and the facts the detailed tier adds for it.
 */
interface SessionItem extends SelectItem {
	when: string;
	status: string;
	facts: Fact[];
	/** The goal a goal row or its member row belongs to; the selection shows that goal's members. */
	goal?: string;
	/** Lazily resolves the session Enter resumes for a goal row, keeping `realpathSync` off filter keystrokes. */
	resolveResume?: () => string;
}

/** Rows one session takes in the list: the strip under each session shows from standard up. */
function rowsPerSession(): number {
	return tierPolicy().pickerDetail === "status" ? 1 : 2;
}

/** Sessions a page holds at the current tier before the frame says how many rows it has. */
function sessionPageCap(): number {
	return rowsPerSession() === 1 ? COMPACT_VISIBLE_ROWS : VISIBLE_ROWS;
}

/** Rows under the list: the status or legend row, and the selection's facts at detailed. */
function sessionTrailRows(): number {
	return 1 + (tierPolicy().pickerDetail === "pane" ? DETAIL_FACT_ROWS : 0);
}

/**
 * Session metadata gets its own row so a narrow picker never drops it
 * (flywheel r4/5). Each session is a selection row: the name or first message
 * with its age at the right. From standard up the turn count, folder and route
 * sit beneath, clipped to one row so every session costs the same two; at
 * compact each session is one row and the selection's strip is the status row
 * under the list. Detailed adds the selection's id, folder and open state.
 */
class SessionSelectList extends SelectList {
	constructor(
		private readonly sessionItems: SessionItem[],
		private readonly visibleSessions: number,
		private readonly hasUnreadable: boolean,
		private readonly unit: string,
	) {
		super(sessionItems, visibleSessions, DEFAULT_SELECT_THEME);
	}

	override render(width: number): string[] {
		if (width <= 0) return [];
		const theme = pancodeTheme();
		const detail = tierPolicy().pickerDetail;
		const selected = Math.max(
			0,
			this.sessionItems.findIndex((item) => item.value === this.getSelectedItem()?.value),
		);
		const [start, end] = centeredWindow(this.sessionItems.length, selected, this.visibleSessions);
		const rows: string[] = [];
		for (let index = start; index < end; index++) {
			const item = this.sessionItems[index];
			if (!item) continue;
			rows.push(
				...selectionRow(theme, {
					focused: index === selected,
					label: item.label,
					meta: item.when,
					...(detail === "status"
						? {}
						: {
								description: truncateToWidth(item.description ?? "", Math.max(1, width - 4), GLYPH.ellipsis, false),
							}),
					width,
				}),
			);
		}
		if (start > 0 || end < this.sessionItems.length)
			rows.push(
				positionRow(
					theme,
					{ start: start + 1, end, total: this.sessionItems.length, unit: this.unit, keys: ["PgUp/PgDn page"] },
					width,
				),
			);
		const focused = this.sessionItems[selected];
		if (!focused) return rows;
		// Compact names the selection's state in words, so it needs no legend; the strips from standard up lead with
		// the bare marker, which the legend row spells out.
		const legend = this.hasUnreadable ? SESSION_STATUS_LEGEND_WITH_UNREADABLE : SESSION_STATUS_LEGEND;
		const trail = detail === "status" ? focused.status : legend;
		rows.push(truncateToWidth(theme.fg("annotation", trail), width, GLYPH.ellipsis, false));
		if (detail === "pane")
			rows.push(...factRows(theme, focused.facts, width, { labelRole: "fieldName", stack: "never" }));
		return rows;
	}

	override handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		return super.handleMouse({ ...event, y: Math.floor(event.y / rowsPerSession()) });
	}
}

/** The session's connection and model the way the composer names them: `mock · mock/judge-model`. */
function shortConnection(meta: SessionMeta): string {
	const connection = sanitizeCallTargetText(meta.connection ?? "");
	const model = sanitizeCallTargetText(meta.model ?? "");
	if (!connection && !model) return "no connection";
	if (connection && model) return `${connection} ${GLYPH.sep} ${model}`;
	return connection || model || "no connection";
}

function previewLine(meta: SessionMeta): string {
	const fork = meta.parentSessionId ? `Fork ${sanitizeCallTargetText(meta.id).slice(0, 6)} ${GLYPH.sep} ` : "";
	const name = sanitizeCallTargetText(meta.name ?? "");
	if (name) return `${fork}${name}`;
	const explicit = sanitizeCallTargetText(meta.firstMessagePreview ?? "");
	if (explicit) return `${fork}${explicit}`;
	const cwdLeaf = sanitizeCallTargetText(meta.cwd ? basename(meta.cwd) : "");
	const id = sanitizeCallTargetText(meta.id) || "Unnamed session";
	return `${id} ${GLYPH.sep} ${cwdLeaf || "no preview"}`;
}

/**
 * The status marker each row leads its strip with, and what it means. Closing a
 * session does not establish that its run succeeded; a session that never ended
 * reads as open only while its owning process is (#420). The picker's legend
 * row is spelled from this same table.
 */
const SESSION_STATUS = {
	open: { glyph: GLYPH.running, word: "open", meaning: "open in a running PanCode" },
	closed: { glyph: GLYPH.queued, word: "not open", meaning: "not open" },
	unreadable: { glyph: GLYPH.warn, word: "unreadable", meaning: "unreadable" },
} as const;

const SESSION_STATUS_LEGEND = [SESSION_STATUS.open, SESSION_STATUS.closed]
	.map((status) => `${status.glyph} ${status.meaning}`)
	.join(` ${GLYPH.sep} `);

const SESSION_STATUS_LEGEND_WITH_UNREADABLE = [SESSION_STATUS.open, SESSION_STATUS.closed, SESSION_STATUS.unreadable]
	.map((status) => `${status.glyph} ${status.meaning}`)
	.join(` ${GLYPH.sep} `);

/**
 * The session's folder: its leaf, or the whole recorded path when it is not the current session's folder, so resuming
 * across folders is visible before it happens.
 */
function folderLabel(meta: SessionMeta, currentCwd?: string): string {
	const crosses = currentCwd !== undefined && meta.cwd !== undefined && meta.cwd !== currentCwd;
	return sanitizeCallTargetText(meta.cwd ? (crosses ? meta.cwd : basename(meta.cwd)) : "") || "no folder";
}

type LiveOwnerLookup = (meta: SessionMeta) => ReturnType<typeof liveSessionOwner>;

/** The turn count, folder and route; `status` leads with the marker alone or with its meaning in words. */
function metaStrip(
	meta: SessionMeta,
	status: "glyph" | "words",
	currentCwd?: string,
	liveOwner: LiveOwnerLookup = liveSessionOwner,
): string {
	const open = liveOwner(meta) ? SESSION_STATUS.open : SESSION_STATUS.closed;
	const count = typeof meta.messageCount === "number" ? meta.messageCount : 0;
	const countLabel = count === 1 ? "1 turn" : `${count} turns`;
	const lead = status === "glyph" ? [`${open.glyph} ${countLabel}`] : [`${open.glyph} ${open.word}`, countLabel];
	// meta.json describes the session, not its spend; the picker shows no spend (#434).
	return [...lead, folderLabel(meta, currentCwd), shortConnection(meta)].join(` ${GLYPH.sep} `);
}

/** What the detailed tier adds for the selection: the id `--resume` takes, the whole folder, and the open state. */
function sessionFacts(meta: SessionMeta, liveOwner: LiveOwnerLookup = liveSessionOwner): Fact[] {
	const owner = liveOwner(meta);
	return [
		{ label: "id", value: sanitizeCallTargetText(meta.id) || "unknown", fit: "clip" },
		{ label: "folder", value: sanitizeCallTargetText(meta.cwd ?? "") || "no folder", fit: "clip" },
		{
			label: "state",
			value: owner
				? `${SESSION_STATUS.open.glyph} ${SESSION_STATUS.open.meaning} ${GLYPH.sep} pid ${owner.pid}`
				: `${SESSION_STATUS.closed.glyph} ${SESSION_STATUS.closed.meaning}`,
			fit: "clip",
		},
	];
}

function unreadableSessionItem(session: UnreadableSession, now: number): SessionItem {
	const id = sanitizeCallTargetText(session.id) || "unknown";
	const reason = sanitizeCallTargetText(session.reason) || "unreadable";
	const path = sanitizeCallTargetText(session.path);
	const strip = [`${SESSION_STATUS.unreadable.glyph} ${SESSION_STATUS.unreadable.word}`, reason, path]
		.filter(Boolean)
		.join(` ${GLYPH.sep} `);
	return {
		value: session.id,
		label: `${id} ${GLYPH.sep} unreadable`,
		description: strip,
		status: strip,
		facts: [
			{ label: "id", value: id, fit: "clip" },
			{ label: "path", value: path || "unknown", fit: "clip" },
			{ label: "reason", value: reason, fit: "clip" },
		],
		when: relative(session.lastActivityAt, now, { fallback: GLYPH.none }),
	};
}

/**
 * The saved name, first message or fallback identity stays visible as metadata yields.
 * Keep the canonical ID as the selection value, independent of display text.
 */
function sessionItem(
	meta: SessionMeta,
	now: number,
	currentCwd?: string,
	liveOwner: LiveOwnerLookup = liveSessionOwner,
): SessionItem {
	const labels = meta.labels?.map(sanitizeCallTargetText).filter(Boolean).join(", ");
	const labelText = labels ? `labels: ${labels}` : "";
	const join = (strip: string): string => [strip, labelText].filter(Boolean).join(` ${GLYPH.sep} `);
	return {
		value: meta.id,
		label: previewLine(meta),
		description: join(metaStrip(meta, "glyph", currentCwd, liveOwner)),
		status: join(metaStrip(meta, "words", currentCwd, liveOwner)),
		facts: sessionFacts(meta, liveOwner),
		when: relative(activityAt(meta), now, { fallback: GLYPH.none }),
	};
}

function buildSessionItems(
	entries: ReadonlyArray<PickerSessionEntry>,
	now: number,
	liveOwner: LiveOwnerLookup = liveSessionOwner,
): SessionItem[] {
	return entries.map((entry) =>
		entry.kind === "unreadable"
			? unreadableSessionItem(entry.session, now)
			: sessionItem(entry.meta, now, undefined, liveOwner),
	);
}

function activityAt(meta: SessionMeta): string {
	return meta.lastActivityAt ?? meta.endedAt ?? meta.createdAt ?? "";
}

/** A goal the picker lists: its row and its resumable members, most recently active first. */
interface PickerGoal {
	row: ThreadRow;
	members: SessionMeta[];
}

/** Multi-member goal rows select by this prefix, never a session id; Enter resumes their preferred member. */
const GOAL_VALUE_PREFIX = "goal:";
const GOAL_STATE_ORDER: readonly ThreadState[] = ["Needs you", "Active", "Parked", "Settled"];

/** Newest first; ties keep their order. */
function byRecency(a: string, b: string): number {
	return a === b ? 0 : a > b ? -1 : 1;
}

/**
 * Goals in list order: the current goal, then by state, then by latest member activity. Archived goals and goals
 * with no resumable member are not listed.
 */
function pickerGoals(rows: readonly ThreadRow[]): PickerGoal[] {
	return rows
		.flatMap((row) => {
			if (row.state === "Archived") return [];
			const members = row.members
				.filter((meta) => meta.hasModelTurn !== false)
				.sort((a, b) => byRecency(activityAt(a), activityAt(b)));
			return members.length > 0 ? [{ row, members }] : [];
		})
		.sort(
			(a, b) =>
				Number(b.row.current) - Number(a.row.current) ||
				GOAL_STATE_ORDER.indexOf(a.row.state) - GOAL_STATE_ORDER.indexOf(b.row.state) ||
				byRecency(activityAt(a.members[0] as SessionMeta), activityAt(b.members[0] as SessionMeta)),
		);
}

interface SearchToken {
	readonly raw: string;
	readonly lower: string;
}

/** Every token is in the title, literally or as a fuzzy subsequence; an empty query matches. */
function titleMatches(title: string, tokens: readonly SearchToken[]): boolean {
	if (tokens.length === 0) return true;
	const lower = title.toLowerCase();
	return tokens.every((token) => lower.includes(token.lower) || fuzzyMatch(token.raw, title).matches);
}

/** A goal's own row: its title, then its state, reason, member count and, across folders, folder count. */
function goalItem(
	goal: PickerGoal,
	now: number,
	currentCwd?: string,
	liveOwner: LiveOwnerLookup = liveSessionOwner,
): SessionItem {
	const { row, members } = goal;
	const single = members.length === 1 ? members[0] : undefined;
	const folders = new Set(members.map((meta) => meta.cwd ?? ""));
	const strip = [
		sanitizeCallTargetText(row.reason) || row.state,
		members.length === 1 ? "1 session" : `${members.length} sessions`,
		folders.size > 1 ? `${folders.size} folders` : "",
		single ? folderLabel(single, currentCwd) : "",
	]
		.filter(Boolean)
		.join(` ${GLYPH.sep} `);
	const id = sanitizeCallTargetText(row.id) || "unknown";
	return {
		value: single ? single.id : `${GOAL_VALUE_PREFIX}${row.id}`,
		label: sanitizeCallTargetText(row.title) || "Untitled goal",
		description: strip,
		status: strip,
		facts: single
			? sessionFacts(single, liveOwner)
			: [
					{ label: "goal", value: id, fit: "clip" },
					{ label: "folders", value: [...folders].map(sanitizeCallTargetText).join(", ") || "no folder", fit: "clip" },
					{ label: "state", value: strip, fit: "clip" },
				],
		when: relative(activityAt(members[0] as SessionMeta), now, { fallback: GLYPH.none }),
	};
}

/** Members sit indented under their goal and select by their own session id. */
function memberItem(
	meta: SessionMeta,
	goal: string,
	now: number,
	currentCwd?: string,
	liveOwner: LiveOwnerLookup = liveSessionOwner,
): SessionItem {
	const item = sessionItem(meta, now, currentCwd, liveOwner);
	return { ...item, label: `  ${item.label}`, description: `  ${item.description ?? ""}`, goal };
}

/**
 * The goal rows a query keeps. A title hit shows the goal, and its members while the selection is on it; a goal
 * matched only through members always shows just those members.
 */
function buildGoalItems(
	goals: readonly PickerGoal[],
	query: string,
	expanded: string | undefined,
	now: number,
	currentCwd?: string,
	headOf?: (goal: PickerGoal, now: number) => SessionItem,
	liveOwner: LiveOwnerLookup = liveSessionOwner,
): SessionItem[] {
	const tokens: SearchToken[] = query
		.trim()
		.split(/\s+/u)
		.filter(Boolean)
		.map((raw) => ({ raw, lower: raw.toLowerCase() }));
	const out: SessionItem[] = [];
	for (const goal of goals) {
		const titleHit = titleMatches(goal.row.title, tokens);
		const kept = titleHit
			? goal.members
			: filterPickerEntries(
					goal.members.map((meta) => ({ kind: "session" as const, meta })),
					query,
				).map((entry) => (entry as Extract<PickerSessionEntry, { kind: "session" }>).meta);
		if (kept.length === 0) continue;
		const baseHead = headOf ? headOf(goal, now) : goalItem(goal, now, currentCwd, liveOwner);
		// Resolve the preferred member only on Enter so filter typing never touches `realpathSync`.
		const resolveResume = (): string => (goalMemberToOpen(goal.row, kept) ?? (kept[0] as SessionMeta)).id;
		const head: SessionItem = { ...baseHead, goal: goal.row.id, resolveResume };
		out.push(head);
		if (goal.members.length > 1 && (!titleHit || expanded === goal.row.id)) {
			for (const meta of kept) out.push(memberItem(meta, goal.row.id, now, currentCwd, liveOwner));
		}
	}
	return out;
}

export interface OpenSessionOverlayDeps {
	session: SessionContract;
	/** Pre-read workspace listing so `/resume` scans ledgers once before opening the picker. */
	listing?: SessionListing;
	onResume: (sessionId: string) => void;
	onClose: () => void;
	/** Prefills the search box, so `/resume <id>` that missed opens already filtered. */
	initialQuery?: string;
	/**
	 * The goals that own the listing's sessions, possibly with members from other folders. Present, the picker lists
	 * goals and expands a multi-member goal to its sessions; absent or failing, it lists sessions.
	 */
	goalRows?: (sessions: readonly SessionMeta[]) => readonly ThreadRow[];
}

/**
 * SelectList navigation keys (arrows + Enter) route to the list; everything
 * else feeds the search Input which live-filters the candidate set. pi-tui key
 * matching avoids treating fragmented arrow escape sequences as overlay close.
 */
function isLikelyCompleteEscapeSequence(data: string): boolean {
	if (!data.startsWith(ESC)) return false;
	const rest = data.slice(1);
	if (/^\[[0-9;:?]*[A-Za-z~]$/.test(rest)) return true;
	return /^O.$/.test(rest);
}

function isPotentialEscapeSequence(data: string): boolean {
	if (isBareEscape(data)) return true;
	if (!data.startsWith(ESC)) return false;
	if (`${ESC}[`.startsWith(data) || `${ESC}O`.startsWith(data)) return true;
	if (data.startsWith(`${ESC}[`)) return !isLikelyCompleteEscapeSequence(data);
	if (data.startsWith(`${ESC}O`)) return data.length < 3;
	return false;
}

function isBareEscape(data: string): boolean {
	return data.length === 1 && matchesKey(data, "esc");
}

function pickerEntryId(entry: PickerSessionEntry): string {
	return entry.kind === "session" ? entry.meta.id : entry.session.id;
}

function pickerEntryActivityAt(entry: PickerSessionEntry): string {
	return entry.kind === "session"
		? (entry.meta.lastActivityAt ?? entry.meta.endedAt ?? entry.meta.createdAt ?? "")
		: entry.session.lastActivityAt;
}

/** @internal */
function createSessionOverlayBox(
	entries: ReadonlyArray<PickerSessionEntry>,
	onSelect: (sessionId: string) => void,
	onClose: () => void,
	options: {
		escapeGraceMs?: number;
		initialQuery?: string;
		requestRender?: () => void;
		/** Listed goals replace the readable sessions; unreadable entries follow them. */
		goals?: readonly PickerGoal[];
		/** The current session's folder; members recorded elsewhere show their whole path. */
		currentCwd?: string;
	} = {},
): FocusBox & { dispose(): void; escapeLayers(): EscapeLayers } {
	const input = new Input();
	const noMatchView = new Text("");
	const { goals, currentCwd } = options;
	const allEntries = goals ? entries.filter((entry) => entry.kind === "unreadable") : [...entries];
	const ownerCache = new Map<string, ReturnType<typeof liveSessionOwner>>();
	const liveOwner: LiveOwnerLookup = (meta) => {
		if (!ownerCache.has(meta.id)) ownerCache.set(meta.id, liveSessionOwner(meta));
		return ownerCache.get(meta.id) ?? null;
	};
	let goalHeadMinute = -1;
	const goalHeadCache = new Map<PickerGoal, SessionItem>();
	const headOf = (goal: PickerGoal, now: number): SessionItem => {
		const minute = Math.floor(now / 60_000);
		if (minute !== goalHeadMinute) {
			goalHeadMinute = minute;
			goalHeadCache.clear();
		}
		let head = goalHeadCache.get(goal);
		if (head === undefined) {
			head = goalItem(goal, now, currentCwd, liveOwner);
			goalHeadCache.set(goal, head);
		}
		return head;
	};
	let expanded: string | undefined;
	let items: SessionItem[] = [];
	let lastQuery = "";
	let selectedSessionId: string | undefined;
	// Sessions the dock has room for: one or two rows each (by tier) under the
	// filter row, a position row, the legend or status row and, at detailed,
	// the selection's facts; never more than a page of the tier. Zero means the
	// frame has not said yet, so the page cap stands.
	let visibleBudget = sessionPageCap();
	let list = buildList();
	let pendingEscape = "";
	let pendingEscapeTimer: ReturnType<typeof setTimeout> | null = null;
	const box = new FocusBox(input, { onInput: handleInput }) as FocusBox & {
		dispose(): void;
		setBodyRows(rows: number): void;
		escapeLayers(): EscapeLayers;
	};
	// A typed filter is a layer of its own: Esc clears it and keeps the picker, and a second Esc closes.
	box.escapeLayers = (): EscapeLayers => [
		input.getValue().length > 0 && {
			verb: "clear filter",
			short: "clear",
			back: () => {
				input.setValue("");
				lastQuery = "";
				applyFilter();
				options.requestRender?.();
			},
		},
		{ verb: "close", back: closeOverlay },
	];
	const escapeOnce = (): void => {
		clearPendingEscape();
		backOutOneLayer(box.escapeLayers());
	};
	box.setBodyRows = (rows: number): void => {
		const cap = sessionPageCap();
		const next =
			rows > 0 ? Math.max(1, Math.min(cap, Math.floor((rows - 2 - sessionTrailRows()) / rowsPerSession()))) : cap;
		if (next === visibleBudget) return;
		visibleBudget = next;
		applyFilter();
	};
	box.undoInput = () => {
		input.applyEdit("undo");
		lastQuery = input.getValue();
		applyFilter();
		return true;
	};
	box.dispose = (): void => {
		clearPendingEscape();
	};
	input.setValue(options.initialQuery ?? "");
	input.onSubmit = () => commitSelection();
	if (options.initialQuery) {
		lastQuery = options.initialQuery;
		applyFilter();
	} else {
		rebuildChildren();
	}
	followSelection();
	return box;

	function buildList(): SelectList {
		const now = Date.now();
		const shown = filterPickerEntries(allEntries, lastQuery);
		items = [
			...(goals ? buildGoalItems(goals, lastQuery, expanded, now, currentCwd, headOf, liveOwner) : []),
			...buildSessionItems(shown, now, liveOwner),
		];
		const visible = Math.min(visibleBudget, Math.max(1, items.length || 1));
		const list = new SessionSelectList(
			items,
			visible,
			shown.some((entry) => entry.kind === "unreadable"),
			goals ? "rows" : "sessions",
		);
		list.onSelect = (item: SelectItem): void => {
			choose(item.value);
		};
		list.onCancel = (): void => {
			escapeOnce();
		};
		return list;
	}

	function rebuildChildren(): void {
		box.clear();
		box.addChild(input);
		if (items.length === 0) {
			// With nothing to filter, the miss is not the filter's: say the list is empty instead of offering to clear it.
			const none = allEntries.length === 0 && !goals?.length;
			noMatchView.setText(
				emptyState(
					pancodeTheme(),
					none ? "No sessions in this folder yet" : "no matching sessions",
					SESSION_OVERLAY_WIDTH,
					{
						remedy: none ? "Your first prompt starts one" : "Esc clears the filter",
					},
				).join("\n"),
			);
			box.addChild(noMatchView);
		} else {
			box.addChild(list);
		}
		box.invalidate();
	}

	function applyFilter(): void {
		// Keep identity through reordering and an empty-result query/undo.
		selectedSessionId = list.getSelectedItem()?.value ?? selectedSessionId;
		list = buildList();
		const selectedIndex = items.findIndex((item) => item.value === selectedSessionId);
		if (selectedIndex >= 0) list.setSelectedIndex(selectedIndex);
		selectedSessionId = list.getSelectedItem()?.value ?? selectedSessionId;
		rebuildChildren();
		followSelection();
	}

	/** The selected row's goal shows its members; leaving it folds them back. */
	function followSelection(): void {
		const goal = selectedItem()?.goal;
		if (goal === expanded) return;
		expanded = goal;
		applyFilter();
	}

	function selectedItem(): SessionItem | undefined {
		const value = list.getSelectedItem()?.value;
		return items.find((item) => item.value === value);
	}

	function commitSelection(): void {
		const selected = list.getSelectedItem();
		if (selected) choose(selected.value);
	}

	/** A goal row resumes its preferred member; any other row resumes its exact session. */
	function choose(value: string): void {
		const item = items.find((entry) => entry.value === value);
		onSelect(item?.resolveResume ? item.resolveResume() : value);
		closeOverlay();
	}

	function moveSelectionByPage(direction: -1 | 1): void {
		const selected = list.getSelectedItem();
		const currentIndex = selected ? items.findIndex((item) => item.value === selected.value) : 0;
		const targetIndex = currentIndex + direction * visibleBudget;
		list.setSelectedIndex(targetIndex);
		followSelection();
		box.invalidate();
	}

	function closeOverlay(): void {
		clearPendingEscape();
		onClose();
	}

	function clearPendingEscape(): void {
		if (pendingEscapeTimer) clearTimeout(pendingEscapeTimer);
		pendingEscapeTimer = null;
		pendingEscape = "";
	}

	function armPendingEscape(data: string): void {
		if (pendingEscapeTimer) clearTimeout(pendingEscapeTimer);
		pendingEscape = data;
		pendingEscapeTimer = setTimeout(() => {
			pendingEscapeTimer = null;
			pendingEscape = "";
			escapeOnce();
		}, options.escapeGraceMs ?? SESSION_ESCAPE_GRACE_MS);
		pendingEscapeTimer.unref?.();
	}

	function dispatchResolvedInput(data: string): void {
		const keybindings = getKeybindings();
		if (keybindings.matches(data, "tui.select.pageUp")) {
			moveSelectionByPage(-1);
			return;
		}
		if (keybindings.matches(data, "tui.select.pageDown")) {
			moveSelectionByPage(1);
			return;
		}
		if (keybindings.matches(data, "tui.select.up") || keybindings.matches(data, "tui.select.down")) {
			list.handleInput(data);
			followSelection();
			return;
		}
		if (keybindings.matches(data, "tui.select.confirm") || data === "\n") {
			list.handleInput(data);
			return;
		}
		input.handleInput(data);
		const next = input.getValue();
		if (next !== lastQuery) {
			lastQuery = next;
			applyFilter();
		}
	}

	function handleInput(data: string): void {
		if (pendingEscape) {
			const combined = `${pendingEscape}${data}`;
			if (isLikelyCompleteEscapeSequence(combined)) {
				clearPendingEscape();
				dispatchResolvedInput(combined);
				return;
			}
			if (isPotentialEscapeSequence(combined)) {
				armPendingEscape(combined);
				return;
			}
			// A lone Esc followed by an ordinary key: the Esc backs out one layer, and the key still counts if the picker stays.
			const closing = box.escapeLayers().filter(Boolean).length === 1;
			escapeOnce();
			if (!closing) dispatchResolvedInput(data);
			return;
		}
		if (isBareEscape(data)) {
			armPendingEscape(data);
			return;
		}
		if (matchesKey(data, "esc")) {
			escapeOnce();
			return;
		}
		dispatchResolvedInput(data);
	}
}

/** The listing's goals, or undefined so the picker lists sessions as it does without a goal provider. */
function readGoals(
	goalRows: OpenSessionOverlayDeps["goalRows"],
	sessions: readonly SessionMeta[],
): PickerGoal[] | undefined {
	if (!goalRows) return undefined;
	try {
		return pickerGoals(goalRows(sessions));
	} catch {
		// A goal store that cannot answer must not cost the operator the session list.
		return undefined;
	}
}

export function openSessionOverlay(tui: TUI, deps: OpenSessionOverlayDeps): OverlayHandle {
	const listed =
		deps.listing ??
		(deps.session.listing ? deps.session.listing() : { sessions: [...deps.session.history()], unreadable: [] });
	const entries: PickerSessionEntry[] = [
		...listed.sessions
			.filter((session) => session.hasModelTurn !== false)
			.map((meta) => ({ kind: "session" as const, meta })),
		...listed.unreadable.map((session) => ({ kind: "unreadable" as const, session })),
	];
	if (listed.unreadable.length > 0) {
		entries.sort((a, b) => {
			const aAt = pickerEntryActivityAt(a);
			const bAt = pickerEntryActivityAt(b);
			return aAt === bAt ? pickerEntryId(a).localeCompare(pickerEntryId(b)) : aAt > bAt ? -1 : 1;
		});
	}
	const goals = readGoals(deps.goalRows, listed.sessions);
	const currentCwd = goals ? (deps.session.current()?.cwd ?? process.cwd()) : undefined;
	const box = createSessionOverlayBox(
		entries,
		(sessionId) => deps.onResume(sessionId),
		() => deps.onClose(),
		{
			...(deps.initialQuery !== undefined ? { initialQuery: deps.initialQuery } : {}),
			requestRender: () => tui.requestRender(),
			...(goals ? { goals } : {}),
			...(currentCwd !== undefined ? { currentCwd } : {}),
		},
	);
	const handle = showPancodeOverlayFrame(tui, box, {
		markerId: "resume",
		title: "Sessions",
		footerHint: (innerWidth) =>
			buildResponsiveHint(
				[FILTER_HINT, { key: "Enter", verb: "resume" }],
				escapeHintEntry(box.escapeLayers()),
			)(innerWidth),
	});
	return {
		...handle,
		hide(): void {
			box.dispose();
			handle.hide();
		},
	};
}
