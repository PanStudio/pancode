// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { isSameOrDescendant } from "../../core/path-containment.js";
import { resolveSafeCwd } from "../../core/safe-exec.js";
import { DOCK_SLOTS, PARKING_TAB_LABEL } from "../../domains/panes/dock-controller.js";
import {
	findOwnedTabByName,
	type MuxContract,
	type MuxPaneKind,
	type MuxPaneRecord,
	PANE_LAYOUTS,
} from "../../domains/panes/index.js";
import {
	type BoundFocusTarget,
	type BoundKeyboardTarget,
	type BoundZoomTarget,
	type KeyboardTargetMiss,
	PANE_HANDOFF_LABEL_SUFFIX,
	type PanesArrangeResult,
	type PanesBoardController,
	type PanesCloseResult,
	type PanesCommandExitSummary,
	type PanesCommandReadResult,
	type PanesDockReport,
	type PanesFocusResult,
	type PanesFullInventory,
	type PanesInventoryPane,
	type PanesInventoryTab,
	type PanesOperations,
	type PanesOutputWaitResult,
	type PanesParkResult,
	type PanesRenameResult,
	type PanesResizeResult,
	type PanesWakeResult,
	type PanesWatchController,
	type PanesYaziController,
	type PanesZoomResult,
} from "../../domains/panes/operations.js";

const PANE_NAME_MAX_CHARS = 48;
const DEFAULT_OUTPUT_WAIT_MS = 30_000;
const MIN_OUTPUT_WAIT_MS = 100;
const MAX_OUTPUT_WAIT_MS = 600_000;
const DEFAULT_OUTPUT_WAIT_LINES = 200;
const MAX_OUTPUT_WAIT_LINES = 400;
const DEFAULT_COMMAND_READ_LINES = 120;
const MAX_COMMAND_READ_LINES = 400;
/** Reserved targets, anchor names and singleton dock names that user-named panes or tabs cannot claim. */
const RESERVED_PANE_NAMES: ReadonlySet<string> = new Set([
	"self",
	"all",
	"pancode",
	"main",
	"parked",
	PARKING_TAB_LABEL,
	...DOCK_SLOTS,
]);

/** Validate a Panos-supplied pane or tab name. */
export function validatePaneName(raw: string): { ok: true; name: string } | { ok: false; reason: string } {
	const name = raw.trim();
	if (name.length === 0) return { ok: false, reason: "name must not be empty" };
	if (name.length > PANE_NAME_MAX_CHARS) {
		return { ok: false, reason: `name must be at most ${PANE_NAME_MAX_CHARS} characters` };
	}
	if ([...name].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f)) {
		return { ok: false, reason: "name must not contain control characters" };
	}
	if (RESERVED_PANE_NAMES.has(name.toLowerCase())) {
		return { ok: false, reason: `'${name}' is a reserved name` };
	}
	return { ok: true, name };
}

/** Resolve and validate a pane working directory, bounded to the session workspace (symlinks included). */
export function resolvePaneCwd(
	requested: string | undefined,
	baseCwd: string,
): { ok: true; cwd: string } | { ok: false; reason: string } {
	if (requested === undefined) return { ok: true, cwd: baseCwd };
	const trimmed = requested.trim();
	if (trimmed.length === 0) return { ok: false, reason: "cwd must not be empty" };
	const expanded =
		trimmed === "~"
			? homedir()
			: trimmed.startsWith("~/") || trimmed.startsWith("~\\")
				? resolve(homedir(), trimmed.slice(2))
				: trimmed;
	let candidate: string;
	try {
		candidate = resolveSafeCwd(expanded, baseCwd);
	} catch {
		return { ok: false, reason: `cwd '${requested}' escapes the session workspace` };
	}
	let realRoot: string;
	let realCandidate: string;
	try {
		realRoot = realpathSync(resolve(baseCwd));
		realCandidate = realpathSync(candidate);
		if (!statSync(realCandidate).isDirectory()) throw new Error("not a directory");
	} catch {
		return { ok: false, reason: `workspace path is not an existing directory: ${requested}` };
	}
	if (!isSameOrDescendant(realCandidate, realRoot)) {
		return { ok: false, reason: `cwd '${requested}' escapes the session workspace through a symbolic link` };
	}
	return { ok: true, cwd: realCandidate };
}

/** Canonical human-facing name of an owned pane record. */
export function paneDisplayName(record: MuxPaneRecord): string {
	return record.name ?? record.label;
}

/** Match an owned pane strictly by exact canonical name (case-insensitive); never by host id, substring or purpose. */
function matchExactPane(owned: ReadonlyArray<MuxPaneRecord>, target: string): MuxPaneRecord | null {
	const trimmed = target.trim();
	if (trimmed.length === 0) return null;
	const needle = trimmed.toLowerCase();
	return owned.find((record) => paneDisplayName(record).toLowerCase() === needle) ?? null;
}

/** Legacy fuzzy matcher kept solely for handoff peer ops until S5 moves them to `peers`. */
export function matchFuzzyPeerPane(owned: ReadonlyArray<MuxPaneRecord>, target: string): MuxPaneRecord | null {
	const trimmed = target.trim();
	if (trimmed.length === 0) return null;
	const needle = trimmed.toLowerCase();
	const newestFirst = [...owned].reverse();
	return (
		newestFirst.find((record) => paneDisplayName(record).toLowerCase() === needle) ??
		newestFirst.find((record) => record.ref.paneId.toLowerCase() === needle) ??
		newestFirst.find((record) => record.label.toLowerCase().includes(needle)) ??
		newestFirst.find((record) => record.purpose === needle) ??
		null
	);
}

export interface PanesLayoutOperationsContext {
	mux: MuxContract;
	unavailableReason: () => string;
	docks: () => Promise<ReadonlyArray<PanesDockReport>>;
	/** Single FIFO mutex shared across all namespace-mutating ops (open, rename, park, wake, close). */
	serializeNamespace: <T>(task: () => Promise<T>) => Promise<T>;
	getYazi: () => PanesYaziController | null;
	getWatch: () => PanesWatchController | null;
	getBoard: () => PanesBoardController | null;
	getExitedCommandSummary?: (name: string) => PanesCommandExitSummary | undefined;
	forgetExitedCommandSummary?: (name: string) => void;
}

/** Check whether `candidate` collides with any live pane, exited pane, owned tab, parked logical tab, or anchor tab. */
async function findNameCollision(
	mux: MuxContract,
	candidate: string,
	options: { excludePaneId?: string; excludeTabId?: string; allowExistingTab?: boolean } = {},
): Promise<string | null> {
	const lower = candidate.trim().toLowerCase();
	for (const record of mux.list()) {
		if (options.excludePaneId !== undefined && record.ref.paneId === options.excludePaneId) continue;
		if (paneDisplayName(record).toLowerCase() === lower) {
			return `a pane named '${paneDisplayName(record)}' is already open`;
		}
	}
	for (const exited of mux.exitedPanes()) {
		if (exited.name.toLowerCase() === lower) {
			return `an exited pane named '${exited.name}' is still recorded; close it before reusing that name`;
		}
	}
	const snapshot = await mux.liveSnapshot();
	const selfTabId = mux.detection().self.tabId;
	if (snapshot && selfTabId !== null) {
		const anchorTab = snapshot.tabs.find((tab) => tab.tabId === selfTabId);
		const anchorLabel = (anchorTab?.label || "main").trim().toLowerCase();
		if (anchorLabel === lower) return `'${candidate}' is the name of PanCode's own tab`;
	}
	if (!options.allowExistingTab) {
		for (const tab of mux.ownedTabs()) {
			if (options.excludeTabId !== undefined && tab.tabId === options.excludeTabId) continue;
			if (tab.name.toLowerCase() === lower) {
				return `a tab named '${tab.name}' already exists; pane and tab names must be unique`;
			}
		}
		for (const parkedTab of mux.parkedTabNames()) {
			if (parkedTab.toLowerCase() === lower) {
				return `a tab named '${parkedTab}' is held by parked pane(s); pane and tab names must be unique`;
			}
		}
	}
	return null;
}

/**
 * Single unified collision check for opening a pane (optionally inside a named tab).
 * Shared across view opens, argv opens and command opens so no path can drift.
 */
export async function checkOpenNames(
	mux: MuxContract,
	paneName: string,
	tabName: string | undefined,
): Promise<string | null> {
	if (tabName !== undefined && paneName.toLowerCase() === tabName.toLowerCase()) {
		return `pane and tab cannot share the same name '${paneName}'`;
	}
	if (tabName !== undefined) {
		const tabCollision = await findNameCollision(mux, tabName, { allowExistingTab: true });
		if (tabCollision !== null) return `invalid tab '${tabName}': ${tabCollision}`;
	}
	return await findNameCollision(mux, paneName);
}

function paneRecordKind(record: MuxPaneRecord): MuxPaneKind {
	return record.kind ?? (record.purpose === "utility" ? "utility" : "view");
}

async function waitPaneOutput(
	ctx: PanesLayoutOperationsContext,
	request: Parameters<PanesOperations["waitOutput"]>[0],
): Promise<PanesOutputWaitResult> {
	if (!ctx.mux.available()) return { status: "unavailable", reason: ctx.unavailableReason() };
	const matchText = typeof request.match === "string" && request.match.length > 0 ? request.match : null;
	const regexText = typeof request.regex === "string" && request.regex.length > 0 ? request.regex : null;
	const pattern = regexText ?? matchText;
	if (
		(matchText !== null) === (regexText !== null) ||
		pattern === null ||
		(request.match !== undefined && matchText === null) ||
		(request.regex !== undefined && regexText === null)
	) {
		return { status: "refused", reason: "provide exactly one of match or regex (non-empty)" };
	}
	const trimmed = request.target.trim();
	const pane = matchExactPane(ctx.mux.list(), request.target);
	if (!pane) {
		const needle = trimmed.toLowerCase();
		const exited = ctx.mux.exitedPanes().find((entry) => entry.name.toLowerCase() === needle);
		if (exited) {
			const exit = exited.kind === "command" ? ctx.getExitedCommandSummary?.(exited.name) : undefined;
			return { status: "gone", target: exited.name, ...(exit !== undefined ? { exit } : {}) };
		}
		return { status: "not-found", target: trimmed };
	}
	const name = paneDisplayName(pane);
	const kind = paneRecordKind(pane);
	if (kind !== "command") {
		return {
			status: "refused",
			reason: `pane '${name}' is a ${kind} pane; output wait applies only to command panes`,
		};
	}
	const rawTimeout =
		request.timeoutMs !== undefined && Number.isFinite(request.timeoutMs) ? request.timeoutMs : DEFAULT_OUTPUT_WAIT_MS;
	const timeoutMs = Math.min(MAX_OUTPUT_WAIT_MS, Math.max(MIN_OUTPUT_WAIT_MS, Math.floor(rawTimeout)));
	const rawLines =
		request.lines !== undefined && Number.isFinite(request.lines) ? request.lines : DEFAULT_OUTPUT_WAIT_LINES;
	const lines = Math.min(MAX_OUTPUT_WAIT_LINES, Math.max(1, Math.floor(rawLines)));
	const outcome = await ctx.mux.waitForPaneOutput(pane.ref.paneId, {
		match: pattern,
		...(regexText !== null ? { regex: true } : {}),
		lines,
		timeoutMs,
		...(request.signal !== undefined ? { signal: request.signal } : {}),
	});
	switch (outcome.status) {
		case "matched":
			return {
				status: "matched",
				name,
				matchedLine: outcome.matchedLine,
				text: outcome.text,
				truncated: outcome.truncated,
			};
		case "timed-out":
			return { status: "timed-out", name };
		case "cancelled":
			return { status: "cancelled", name };
		case "gone": {
			const exit = ctx.getExitedCommandSummary?.(name);
			return { status: "gone", target: name, ...(exit !== undefined ? { exit } : {}) };
		}
		case "invalid-pattern":
			return { status: "refused", reason: outcome.reason };
		case "failed":
			return { status: "unavailable", reason: outcome.reason };
	}
}

async function readCommandPane(
	ctx: PanesLayoutOperationsContext,
	target: string,
	lines?: number,
): Promise<PanesCommandReadResult> {
	if (!ctx.mux.available()) return { status: "unavailable", reason: ctx.unavailableReason() };
	const trimmed = target.trim();
	const pane = matchExactPane(ctx.mux.list(), target);
	if (!pane) {
		const needle = trimmed.toLowerCase();
		const exited = ctx.mux.exitedPanes().find((entry) => entry.kind === "command" && entry.name.toLowerCase() === needle);
		if (exited) {
			const exit = ctx.getExitedCommandSummary?.(exited.name);
			return { status: "gone", target: exited.name, ...(exit !== undefined ? { exit } : {}) };
		}
		return { status: "not-found", target: trimmed };
	}
	const kind = paneRecordKind(pane);
	if (kind === "peer" || pane.label.endsWith(PANE_HANDOFF_LABEL_SUFFIX)) {
		return { status: "not-found", target: trimmed };
	}
	const name = paneDisplayName(pane);
	if (kind !== "command") {
		return { status: "refused", reason: `pane '${name}' is a ${kind} pane; read applies only to command panes` };
	}
	const rawLines = lines !== undefined && Number.isFinite(lines) ? lines : DEFAULT_COMMAND_READ_LINES;
	const clampedLines = Math.min(MAX_COMMAND_READ_LINES, Math.max(1, Math.floor(rawLines)));
	const read = await ctx.mux.readPane(pane.ref.paneId, clampedLines);
	if (read === null) return { status: "unavailable", reason: `could not read pane '${name}'` };
	return { status: "read", name, text: read.text, truncated: read.truncated };
}

async function buildPanesInventory(ctx: PanesLayoutOperationsContext): Promise<PanesFullInventory> {
	const available = ctx.mux.available();
	const docks = available ? await ctx.docks() : [];
	if (!available) return { available: false, docks, tabs: [], panes: [] };
	const snapshot = await ctx.mux.liveSnapshot();
	const selfTabId = ctx.mux.detection().self.tabId;
	const ownedTabs = ctx.mux.ownedTabs();
	const tabNameById = new Map<string, string>();
	for (const tab of ownedTabs) tabNameById.set(tab.tabId, tab.name);
	const tabs: PanesInventoryTab[] = [];
	if (snapshot) {
		for (const tab of snapshot.tabs) {
			if (tab.label === PARKING_TAB_LABEL) continue;
			const owned = tabNameById.get(tab.tabId);
			const name = owned ?? (tab.tabId === selfTabId ? tab.label || "main" : tab.label || `tab-${tab.number}`);
			if (!tabNameById.has(tab.tabId)) tabNameById.set(tab.tabId, name);
			if (owned !== undefined || tab.tabId === selfTabId) {
				tabs.push({ name, focused: tab.focused, paneCount: tab.paneCount });
			}
		}
	} else {
		for (const tab of ownedTabs) tabs.push({ name: tab.name, focused: false, paneCount: 0 });
	}
	const panes: PanesInventoryPane[] = [];
	for (const record of ctx.mux.list()) {
		const parked = ctx.mux.isParked(record.ref.paneId);
		const name = paneDisplayName(record);
		const tab = parked ? "parked" : (tabNameById.get(record.ref.tabId) ?? "main");
		panes.push({
			name,
			kind: paneRecordKind(record),
			tab,
			visibility: parked ? "parked" : "visible",
			status: "running",
			focused: !parked && snapshot?.focusedPaneId === record.ref.paneId,
		});
	}
	for (const exited of ctx.mux.exitedPanes()) {
		const exit = exited.kind === "command" ? ctx.getExitedCommandSummary?.(exited.name) : undefined;
		panes.push({
			name: exited.name,
			kind: exited.kind,
			tab: exited.tabName,
			visibility: "parked",
			status: "exited",
			focused: false,
			...(exit !== undefined ? { exit } : {}),
		});
	}
	return { available: true, docks, tabs, panes };
}

function closePanesTarget(
	ctx: PanesLayoutOperationsContext,
	isDockControllerPane: (record: MuxPaneRecord) => boolean,
	closeOwnedPane: (record: MuxPaneRecord) => Promise<boolean>,
	target: string,
): Promise<PanesCloseResult> {
	return ctx.serializeNamespace(async () => {
		if (!ctx.mux.available()) return { status: "unavailable", reason: ctx.unavailableReason() };
		const trimmed = target.trim();
		if (trimmed === "all") {
			// Close only owned panes individually; never close a mixed tab wholesale.
			const labels: string[] = [];
			for (const record of [...ctx.mux.list()]) {
				if (await closeOwnedPane(record)) {
					const name = paneDisplayName(record);
					ctx.forgetExitedCommandSummary?.(name);
					labels.push(name);
				}
			}
			for (const exited of [...ctx.mux.exitedPanes()]) {
				if (ctx.mux.forgetExited(exited.name)) {
					ctx.forgetExitedCommandSummary?.(exited.name);
					labels.push(exited.name);
				}
			}
			// Reconcile any remaining owned tabs: if a foreign pane or self kept an owned tab alive,
			// relinquish ownership and report that non-PanCode panes remained open.
			let keptForeign = false;
			await ctx.mux.liveSnapshot();
			for (const tab of [...ctx.mux.ownedTabs()]) {
				const exitedInTab = ctx.mux
					.exitedPanes()
					.filter((entry) => entry.tabName.toLowerCase() === tab.name.toLowerCase())
					.map((entry) => entry.name);
				const res = await ctx.mux.closeTab(tab.tabId);
				if (res.keptForeign) keptForeign = true;
				for (const extra of res.closedPanes) {
					ctx.forgetExitedCommandSummary?.(extra);
					labels.push(extra);
				}
				for (const name of exitedInTab) ctx.forgetExitedCommandSummary?.(name);
			}
			if (labels.length === 0 && keptForeign) {
				return { status: "refused", reason: "no PanCode-owned panes remain; non-PanCode panes were left open" };
			}
			return { status: "closed", closed: labels.length, labels, ...(keptForeign ? { keptForeign: true } : {}) };
		}
		const pane = matchExactPane(ctx.mux.list(), trimmed);
		if (pane) {
			const name = paneDisplayName(pane);
			const closed = await closeOwnedPane(pane);
			if (closed) ctx.forgetExitedCommandSummary?.(name);
			return closed
				? { status: "closed", closed: 1, labels: [name], kind: "pane" }
				: { status: "not-found", target: trimmed };
		}
		await ctx.mux.liveSnapshot();
		const tab = findOwnedTabByName(ctx.mux.ownedTabs(), trimmed);
		if (tab) {
			const exitedInTab = ctx.mux
				.exitedPanes()
				.filter((entry) => entry.tabName.toLowerCase() === tab.name.toLowerCase())
				.map((entry) => entry.name);
			// Close any managed dock controllers sitting in this tab first so their transport files clean up.
			const controllerClosed: string[] = [];
			for (const record of [...ctx.mux.list()]) {
				if (record.ref.tabId !== tab.tabId) continue;
				if (isDockControllerPane(record)) {
					if (await closeOwnedPane(record)) controllerClosed.push(paneDisplayName(record));
				}
			}
			const result = await ctx.mux.closeTab(tab.tabId);
			const closedPanes = [...controllerClosed, ...result.closedPanes];
			for (const closedName of closedPanes) ctx.forgetExitedCommandSummary?.(closedName);
			const remainingExited = new Set(ctx.mux.exitedPanes().map((entry) => entry.name.toLowerCase()));
			for (const name of exitedInTab) {
				if (!remainingExited.has(name.toLowerCase())) ctx.forgetExitedCommandSummary?.(name);
			}
			if (result.closedTab) {
				return { status: "closed", closed: 1, labels: [tab.name], kind: "tab" };
			}
			if (closedPanes.length > 0) {
				return {
					status: "closed",
					closed: closedPanes.length,
					labels: closedPanes,
					kind: "pane",
					...(result.keptForeign ? { keptForeign: true } : {}),
				};
			}
			if (result.keptForeign) {
				return {
					status: "refused",
					reason: `tab '${tab.name}' contains only panes PanCode did not open; nothing was closed`,
				};
			}
			return { status: "refused", reason: `could not confirm closure of tab '${tab.name}'` };
		}
		const parkedTabName = ctx.mux.parkedTabNames().find((name) => name.toLowerCase() === trimmed.toLowerCase());
		if (parkedTabName !== undefined) {
			const parkedIds = ctx.mux.parkedPaneIdsForTab(null, parkedTabName);
			const closedLabels: string[] = [];
			let anyFailed = false;
			for (const paneId of parkedIds) {
				const record = ctx.mux.list().find((entry) => entry.ref.paneId === paneId);
				if (!record) {
					anyFailed = true;
					continue;
				}
				if (await closeOwnedPane(record)) {
					const name = paneDisplayName(record);
					ctx.forgetExitedCommandSummary?.(name);
					closedLabels.push(name);
				} else {
					anyFailed = true;
				}
			}
			const stillReserved = anyFailed || ctx.mux.parkedPaneIdsForTab(null, parkedTabName).length > 0;
			if (!stillReserved && closedLabels.length > 0) {
				for (const exited of [...ctx.mux.exitedPanes()]) {
					if (exited.tabName.toLowerCase() === parkedTabName.toLowerCase()) {
						ctx.mux.forgetExited(exited.name);
						ctx.forgetExitedCommandSummary?.(exited.name);
					}
				}
				return { status: "closed", closed: 1, labels: [parkedTabName], kind: "tab" };
			}
			if (closedLabels.length > 0) {
				return { status: "closed", closed: closedLabels.length, labels: closedLabels, kind: "pane" };
			}
			return { status: "refused", reason: `could not confirm closure of tab '${parkedTabName}'` };
		}
		if (ctx.mux.forgetExited(trimmed)) {
			ctx.forgetExitedCommandSummary?.(trimmed);
			return { status: "closed", closed: 1, labels: [trimmed], kind: "pane" };
		}
		return { status: "not-found", target: trimmed };
	});
}

export function createPanesLayoutOperations(
	ctx: PanesLayoutOperationsContext,
): Pick<
	PanesOperations,
	| "inventory"
	| "focus"
	| "resolveKeyboardTarget"
	| "executeFocusTarget"
	| "executeZoomTarget"
	| "rename"
	| "resize"
	| "zoom"
	| "arrange"
	| "park"
	| "wake"
	| "close"
	| "waitOutput"
	| "readCommand"
> {
	/** Resolve singleton dock controllers strictly by owned pane identity, never by user-supplied name. */
	const isFilesControllerPane = (record: MuxPaneRecord): boolean => {
		const yazi = ctx.getYazi();
		return yazi?.isOpen() === true && yazi.status().paneId === record.ref.paneId;
	};
	const isWatchControllerPane = (record: MuxPaneRecord): boolean =>
		record.purpose === "watch" && ctx.getWatch()?.isOpen() === true;
	const isBoardControllerPane = (record: MuxPaneRecord): boolean => {
		const board = ctx.getBoard();
		return record.purpose === "board" && board !== null && board.visibility() !== "closed";
	};
	const isDockControllerPane = (record: MuxPaneRecord): boolean =>
		isFilesControllerPane(record) || isWatchControllerPane(record) || isBoardControllerPane(record);
	const isSingletonDockPane = (record: MuxPaneRecord): boolean =>
		isDockControllerPane(record) || ctx.mux.docks().some((dock) => dock.paneId === record.ref.paneId);

	const closeOwnedPane = async (record: MuxPaneRecord): Promise<boolean> => {
		if (isFilesControllerPane(record)) return await (ctx.getYazi()?.close() ?? Promise.resolve(false));
		if (isWatchControllerPane(record)) return await (ctx.getWatch()?.close() ?? Promise.resolve(false));
		if (isBoardControllerPane(record)) return await (ctx.getBoard()?.close() ?? Promise.resolve(false));
		return await ctx.mux.closePane(record.ref.paneId);
	};

	const livePanes = async () => {
		const snapshot = ctx.mux.available() ? await ctx.mux.liveSnapshot() : null;
		return snapshot ? { snapshot, byId: new Map(snapshot.panes.map((entry) => [entry.paneId, entry])) } : null;
	};
	const parkedError = (action: "focus" | "zoom", name: string): string =>
		action === "focus"
			? `pane '${name}' is parked; call action=wake before focusing it`
			: `pane '${name}' is parked; wake it before zooming`;

	async function resolveKeyboardTarget(action: "focus", target: string): Promise<BoundFocusTarget | KeyboardTargetMiss>;
	async function resolveKeyboardTarget(action: "zoom", target: string): Promise<BoundZoomTarget | KeyboardTargetMiss>;
	async function resolveKeyboardTarget(
		action: "focus" | "zoom",
		target: string,
	): Promise<BoundKeyboardTarget | KeyboardTargetMiss> {
		const trimmed = target.trim();
		if (trimmed.length === 0) return { status: "refused", reason: `action=${action} requires target` };
		const live = await livePanes();
		if (!live) return { status: "unavailable", reason: ctx.unavailableReason() };
		if (trimmed.toLowerCase() === "self") {
			const anchorId = ctx.mux.detection().self.paneId;
			if (anchorId === null || !live.byId.has(anchorId)) {
				return {
					status: "unavailable",
					reason: action === "focus" ? "could not focus PanCode" : "could not change zoom on PanCode",
				};
			}
			return { status: "resolved", action, kind: "self", name: "PanCode", paneId: anchorId };
		}
		const pane = matchExactPane(ctx.mux.list(), trimmed);
		if (pane) {
			const name = paneDisplayName(pane);
			if (!live.byId.has(pane.ref.paneId)) return { status: "not-found", target: trimmed };
			if (ctx.mux.isParked(pane.ref.paneId)) return { status: "refused", reason: parkedError(action, name) };
			return { status: "resolved", action, kind: "pane", name, paneId: pane.ref.paneId };
		}
		if (action === "focus") {
			const tab = findOwnedTabByName(ctx.mux.ownedTabs(), trimmed);
			if (tab) {
				const ownedIds = new Set(ctx.mux.list().map((record) => record.ref.paneId));
				const liveOwned = live.snapshot.panes.filter(
					(entry) => entry.tabId === tab.tabId && ownedIds.has(entry.paneId) && !ctx.mux.isParked(entry.paneId),
				);
				const chosen = liveOwned.find((entry) => entry.focused) ?? liveOwned[0];
				return chosen
					? {
							status: "resolved",
							action: "focus",
							kind: "tab",
							name: tab.name,
							tabId: tab.tabId,
							ownedPaneId: chosen.paneId,
						}
					: { status: "refused", reason: `tab '${tab.name}' has no live PanCode-owned pane to focus` };
			}
		}
		return { status: "not-found", target: trimmed };
	}

	const verifyLiveTarget = async (
		bound: BoundKeyboardTarget,
	): Promise<{ ok: true; label?: string } | { ok: false; status: "refused" | "unavailable"; reason: string }> => {
		const live = await livePanes();
		if (!live) return { ok: false, status: "unavailable", reason: ctx.unavailableReason() };
		if (bound.kind === "self") {
			return ctx.mux.detection().self.paneId === bound.paneId && live.byId.has(bound.paneId)
				? { ok: true }
				: { ok: false, status: "refused", reason: "approved target 'PanCode' is no longer available" };
		}
		if (bound.kind === "pane") {
			const current = ctx.mux.list().find((record) => record.ref.paneId === bound.paneId);
			if (
				!current ||
				paneDisplayName(current).toLowerCase() !== bound.name.toLowerCase() ||
				!live.byId.has(bound.paneId)
			) {
				return {
					ok: false,
					status: "refused",
					reason: `approved target '${bound.name}' changed or is no longer available`,
				};
			}
			if (ctx.mux.isParked(bound.paneId)) {
				return { ok: false, status: "refused", reason: parkedError(bound.action, bound.name) };
			}
			return { ok: true, label: current.label };
		}
		const tab = ctx.mux.ownedTabs().find((entry) => entry.tabId === bound.tabId);
		const ownedRecord = ctx.mux.list().find((record) => record.ref.paneId === bound.ownedPaneId);
		return tab &&
			tab.name.toLowerCase() === bound.name.toLowerCase() &&
			ownedRecord &&
			!ctx.mux.isParked(bound.ownedPaneId) &&
			live.byId.get(bound.ownedPaneId)?.tabId === bound.tabId
			? { ok: true }
			: { ok: false, status: "refused", reason: `approved tab '${bound.name}' changed or is no longer available` };
	};

	const executeFocusTarget = async (bound: BoundFocusTarget): Promise<PanesFocusResult> => {
		const check = await verifyLiveTarget(bound);
		if (!check.ok) return { status: check.status, reason: check.reason };
		if (bound.kind === "self") {
			return (await ctx.mux.focusSelf())
				? { status: "focused", kind: "self", name: "PanCode" }
				: { status: "unavailable", reason: "could not focus PanCode" };
		}
		if (bound.kind === "pane") {
			await ctx.mux.unzoomSelf();
			return (await ctx.mux.focusPane(bound.paneId))
				? { status: "focused", kind: "pane", name: bound.name }
				: { status: "unavailable", reason: `could not focus pane '${bound.name}'` };
		}
		// Focus an owned tab via its verified live owned pane so a mixed tab never lands keyboard focus in a foreign pane.
		return (await ctx.mux.focusPane(bound.ownedPaneId))
			? { status: "focused", kind: "tab", name: bound.name }
			: { status: "unavailable", reason: `could not focus tab '${bound.name}'` };
	};

	const executeZoomTarget = async (
		bound: BoundZoomTarget,
		mode: "on" | "off" | "toggle" = "toggle",
	): Promise<PanesZoomResult> => {
		const check = await verifyLiveTarget(bound);
		if (!check.ok) return { status: "unavailable", reason: check.reason };
		if (bound.kind === "self") {
			return (await ctx.mux.zoomSelf(mode))
				? { status: "zoomed", paneId: "self", label: "PanCode", name: "PanCode", mode }
				: { status: "unavailable", reason: "could not change zoom on PanCode" };
		}
		return (await ctx.mux.zoomPane(bound.paneId, mode))
			? { status: "zoomed", paneId: bound.paneId, label: check.label ?? bound.name, name: bound.name, mode }
			: { status: "unavailable", reason: `could not change zoom on pane '${bound.name}'` };
	};

	return {
		inventory: () => buildPanesInventory(ctx),

		resolveKeyboardTarget,
		executeFocusTarget,
		executeZoomTarget,

		async focus(target: string): Promise<PanesFocusResult> {
			const resolved = await resolveKeyboardTarget("focus", target);
			return resolved.status === "resolved" ? executeFocusTarget(resolved) : resolved;
		},

		rename(target: string, newName: string): Promise<PanesRenameResult> {
			return ctx.serializeNamespace(async () => {
				if (!ctx.mux.available()) return { status: "unavailable", reason: ctx.unavailableReason() };
				const checked = validatePaneName(newName);
				if (!checked.ok) return { status: "refused", reason: checked.reason };
				const trimmed = target.trim();
				await ctx.mux.liveSnapshot();
				const tab = findOwnedTabByName(ctx.mux.ownedTabs(), trimmed);
				if (tab) {
					const collision = await findNameCollision(ctx.mux, checked.name, { excludeTabId: tab.tabId });
					if (collision !== null) return { status: "refused", reason: collision };
					const ok = await ctx.mux.renameTab(tab.tabId, checked.name);
					return ok
						? { status: "renamed", kind: "tab", from: tab.name, to: checked.name }
						: { status: "unavailable", reason: `could not rename tab '${tab.name}'` };
				}
				const pane = matchExactPane(ctx.mux.list(), trimmed);
				if (pane) {
					const oldName = paneDisplayName(pane);
					if (isSingletonDockPane(pane)) {
						return { status: "refused", reason: `cannot rename reserved dock pane '${oldName}'` };
					}
					const collision = await findNameCollision(ctx.mux, checked.name, { excludePaneId: pane.ref.paneId });
					if (collision !== null) return { status: "refused", reason: collision };
					const ok = await ctx.mux.renamePane(pane.ref.paneId, checked.name);
					return ok
						? { status: "renamed", kind: "pane", from: oldName, to: checked.name }
						: { status: "unavailable", reason: `could not rename pane '${oldName}'` };
				}
				return { status: "not-found", target: trimmed };
			});
		},

		async resize(target: string, share: number): Promise<PanesResizeResult> {
			if (!ctx.mux.available()) return { status: "unavailable", reason: ctx.unavailableReason() };
			if (!Number.isFinite(share) || share <= 0.05 || share >= 0.95) {
				return { status: "refused", reason: "share must be a number between 0.05 and 0.95" };
			}
			const pane = matchExactPane(ctx.mux.list(), target);
			if (!pane) return { status: "not-found", target: target.trim() };
			const name = paneDisplayName(pane);
			const resized = await ctx.mux.resizePane(pane.ref.paneId, share);
			if (!resized.ok) {
				return {
					status: "refused",
					reason: resized.reason ?? `pane '${name}' cannot be resized (it may be the only pane in its tab)`,
				};
			}
			return {
				status: "resized",
				name,
				share: resized.share,
				...(resized.capped ? { shareCapped: true } : {}),
				...(resized.capReason !== undefined ? { shareCapReason: resized.capReason } : {}),
			};
		},

		async zoom(target: string, mode: "on" | "off" | "toggle" = "toggle"): Promise<PanesZoomResult> {
			const effective = target.trim().length === 0 ? "workers" : target.trim();
			const resolved = await resolveKeyboardTarget("zoom", effective);
			if (resolved.status !== "resolved") {
				return resolved.status === "refused" ? { status: "unavailable", reason: resolved.reason } : resolved;
			}
			return executeZoomTarget(resolved, mode);
		},

		async arrange(request): Promise<PanesArrangeResult> {
			if (!ctx.mux.available()) return { status: "unavailable", reason: ctx.unavailableReason() };
			if (!(PANE_LAYOUTS as ReadonlyArray<string>).includes(request.layout)) {
				return { status: "refused", reason: `layout must be one of ${PANE_LAYOUTS.join(", ")}` };
			}
			const result = await ctx.mux.arrangeTab({
				...(request.tab !== undefined ? { tab: request.tab } : {}),
				layout: request.layout,
			});
			if (!result.ok) {
				if (request.tab !== undefined && result.reason.startsWith("no tab named")) {
					return { status: "not-found", target: request.tab };
				}
				return { status: "refused", reason: result.reason };
			}
			return { status: "arranged", count: result.count, layout: request.layout, tab: result.tab };
		},

		park(target: string): Promise<PanesParkResult> {
			return ctx.serializeNamespace(async () => {
				if (!ctx.mux.available()) return { status: "unavailable", reason: ctx.unavailableReason() };
				const pane = matchExactPane(ctx.mux.list(), target);
				if (!pane) return { status: "not-found", target: target.trim() };
				const name = paneDisplayName(pane);
				if (isFilesControllerPane(pane)) {
					const res = await ctx.getYazi()?.hide();
					return res?.status === "hidden"
						? { status: "parked", name }
						: { status: "refused", reason: res?.reason ?? "could not park the files pane" };
				}
				if (isWatchControllerPane(pane)) {
					return (await ctx.getWatch()?.hide())
						? { status: "parked", name }
						: { status: "refused", reason: "could not park the workers pane" };
				}
				if (isBoardControllerPane(pane)) {
					return (await ctx.getBoard()?.hide())
						? { status: "parked", name }
						: { status: "refused", reason: "could not park the board pane" };
				}
				const ok = await ctx.mux.parkPane(pane.ref.paneId);
				return ok ? { status: "parked", name } : { status: "refused", reason: `could not park pane '${name}'` };
			});
		},

		wake(target: string): Promise<PanesWakeResult> {
			return ctx.serializeNamespace(async () => {
				if (!ctx.mux.available()) return { status: "unavailable", reason: ctx.unavailableReason() };
				const pane = matchExactPane(ctx.mux.list(), target);
				if (!pane) return { status: "not-found", target: target.trim() };
				const name = paneDisplayName(pane);
				if (!ctx.mux.isParked(pane.ref.paneId)) return { status: "woken", name };
				if (isWatchControllerPane(pane)) {
					return (await ctx.getWatch()?.ensureOpen())
						? { status: "woken", name }
						: { status: "refused", reason: "could not wake the workers pane" };
				}
				if (isBoardControllerPane(pane)) {
					return (await ctx.getBoard()?.ensureOpen())
						? { status: "woken", name }
						: { status: "refused", reason: "could not wake the board pane" };
				}
				await ctx.mux.liveSnapshot();
				let refusedReason: string | null = null;
				const woken = await ctx.mux.wakePane(pane.ref.paneId, {
					onRefused: (reason) => {
						refusedReason = reason;
					},
				});
				if (!woken.ok) return { status: "refused", reason: refusedReason ?? `could not wake pane '${name}'` };
				return {
					status: "woken",
					name,
					...(woken.share !== undefined ? { share: woken.share } : {}),
					...(woken.capped === true ? { shareCapped: true } : {}),
					...(woken.capReason !== undefined ? { shareCapReason: woken.capReason } : {}),
					...(woken.stacked === true ? { stacked: true } : {}),
				};
			});
		},

		close: (target: string) => closePanesTarget(ctx, isDockControllerPane, closeOwnedPane, target),

		waitOutput: (request) => waitPaneOutput(ctx, request),
		readCommand: (target, lines) => readCommandPane(ctx, target, lines),
	};
}
