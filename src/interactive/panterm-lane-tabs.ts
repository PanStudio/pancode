// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Attended PanTerm lane-tab lifecycle for dispatched workers.
 *
 * When Panos runs interactively inside PanTerm (outside `herdr`) with an active control channel,
 * each non-shadow worker dispatch opens a read-only `pancode fleet view <runId> --follow --all`
 * tab up to a hard cap of {@link MAX_CONCURRENT_LANE_TABS}, then immediately restores keyboard
 * focus to Panos's tab so the operator's typing stays undisturbed.
 *
 * Never wired in headless `pancode run`, ACP, worker entry, `herdr`, or plain terminals. A tab that
 * fails to open is reported through `notify` and never interferes with dispatch.
 */

import { isSafeId } from "../core/safe-id.js";
import type { TelemetryHub } from "../core/telemetry/hub.js";
import type { DispatchStartedPayload } from "../core/telemetry/live-events.js";
import { sanitizeCallTargetText } from "../lib/call-target/call-target.js";
import {
	focusPantermTab,
	isPantermControlAvailable,
	listPantermTabs,
	openPantermTab,
	PANTERM_LANE_FLAG,
	PANTERM_PANE_ENV,
	PANTERM_PARENT_TAB_FLAG,
	PANTERM_TAB_ENV,
	type PantermTabInfo,
} from "../lib/panterm/control.js";
import type { PantermOpenTabRequest } from "../lib/panterm/control-types.js";
import { pantermTabLaunch, pantermTabTitle } from "../lib/panterm/thread-tabs.js";
import { type AgentTraitLookup, isContextOperationRun } from "../session-control/worker-stream.js";
import { terminalNameProblem, terminalTag } from "../tools/terminal-registry.js";

/** Hard ceiling on concurrent auto-opened PanTerm lane tabs per interactive session. */
export const MAX_CONCURRENT_LANE_TABS = 4;

export interface PantermLaneTabsDeps {
	bus: Pick<TelemetryHub, "subscribe">;
	agentTraits?: AgentTraitLookup;
	getSessionId?: () => string | null;
	getCwd?: () => string;
	stateDir?: string;
	interactiveTty?: () => boolean;
	env?: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
	execPath?: string;
	entryScript?: string;
	maxTabs?: number;
	openTab?: (
		input: PantermOpenTabRequest,
	) => Promise<{ readonly ok: true; readonly tabId: string } | { readonly ok: false; readonly error: string }>;
	focusTab?: (tabId: string) => Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }>;
	listTabs?: () => Promise<PantermTabInfo[] | null>;
	/** Says why a lane tab did not open, such as a panterm.exe WSL cannot run. */
	notify?: (text: string) => void;
}

export interface PantermLaneTabsController {
	/** Number of currently tracked open/opening lane tabs. */
	activeCount(): number;
	dispose(): void;
}

/** Build a clean, single-line tab title (`<agent>: <short-label>`) safe for PanTerm's tab strip. */
function formatLaneTabTitle(agentId: string, task: string | undefined, runId: string): string {
	const agent = sanitizeCallTargetText(agentId).replace(/\s+/g, " ").trim() || "worker";
	const rawLabel = sanitizeCallTargetText(task ?? "")
		.replace(/\s+/g, " ")
		.trim();
	const label = rawLabel.length > 0 ? rawLabel : runId.slice(0, 12);
	return pantermTabTitle(label.length > 0 ? `${agent}: ${label}` : agent);
}

/**
 * The terminal registry's tag for a lane tab, so the session that dispatched the run owns the tab it opened: its
 * `terminal` tool lists it by name and closes it without asking. Empty when no session can own it.
 */
function laneTabTag(sessionId: string | null, runId: string): string {
	const name = `lane-${runId}`;
	if (sessionId === null || !isSafeId(sessionId) || runId.length === 0 || terminalNameProblem(name) !== null) return "";
	return terminalTag(sessionId, "worker-view", name);
}

/**
 * Decide whether a started worker run should open a visible lane tab.
 *
 * Skips shadow/internal helpers and context-operation helpers without hardcoding recipe names
 * (rule 18), while admitting ordinary worker dispatches, council members, and user/agent failover
 * retries.
 */
function shouldOpenLaneTab(
	payload: DispatchStartedPayload,
	options: {
		agentTraits?: AgentTraitLookup;
		activeSessionId?: string | null;
	} = {},
): boolean {
	const activeSession = options.activeSessionId ?? null;
	if (activeSession !== null && payload.sessionId && payload.sessionId !== activeSession) {
		return false;
	}
	if (isContextOperationRun(payload, options.agentTraits)) return false;
	if (payload.agentAudience === "shadow" || payload.agentAudience === "internal") return false;
	if (payload.requestOrigin === "internal" || payload.requestOrigin === "harness") {
		if (payload.council !== undefined) return true;
		if (payload.attempt > 0 && (payload.rootRequestOrigin === "user" || payload.rootRequestOrigin === "agent")) {
			return true;
		}
		return false;
	}
	return true;
}

interface TrackedLaneTab {
	tabId?: string;
	settled: boolean;
}

/**
 * Subscribe to the interactive TelemetryHub bus and open read-only PanTerm lane tabs for attended
 * non-shadow worker dispatches. Returns a no-op controller outside attended PanTerm sessions.
 */
export function createPantermLaneTabs(deps: PantermLaneTabsDeps): PantermLaneTabsController {
	const env = deps.env ?? process.env;
	const platform = deps.platform ?? process.platform;
	const interactiveTty = deps.interactiveTty ?? (() => process.stdout.isTTY === true);
	if (!interactiveTty() || !isPantermControlAvailable(env)) {
		return {
			activeCount: () => 0,
			dispose: () => undefined,
		};
	}

	const maxTabs = Math.max(0, Math.floor(deps.maxTabs ?? MAX_CONCURRENT_LANE_TABS));
	const execPath = deps.execPath ?? process.execPath;
	const entryScript = deps.entryScript ?? process.argv[1];
	const getCwd = deps.getCwd ?? (() => process.cwd());
	const openTab = deps.openTab ?? ((input: PantermOpenTabRequest) => openPantermTab(input, { env, platform }));
	const focusTab = deps.focusTab ?? ((tabId: string) => focusPantermTab(tabId, { env, platform }));
	const listTabs = deps.listTabs ?? (() => listPantermTabs({ env, platform }));

	const openTabs = new Map<string, TrackedLaneTab>();
	let openQueue: Promise<void> = Promise.resolve();
	let disposed = false;

	const markRunSettled = (runId: string): void => {
		const entry = openTabs.get(runId);
		if (entry === undefined) return;
		entry.settled = true;
	};

	const reconcileOpenTabs = async (): Promise<void> => {
		let hasSettledWithTabId = false;
		for (const entry of openTabs.values()) {
			if (entry.settled && entry.tabId !== undefined) {
				hasSettledWithTabId = true;
				break;
			}
		}
		if (!hasSettledWithTabId) return;
		let liveTabs: PantermTabInfo[] | null = null;
		try {
			liveTabs = await listTabs();
		} catch {
			liveTabs = null;
		}
		if (disposed || liveTabs === null) return;
		const liveIds = new Set(liveTabs.map((tab) => tab.id));
		for (const [runId, entry] of openTabs.entries()) {
			if (entry.tabId !== undefined && !liveIds.has(entry.tabId)) {
				openTabs.delete(runId);
			}
		}
	};

	const parentSurfaceId = (): string | undefined =>
		env[PANTERM_PANE_ENV]?.trim() || env[PANTERM_TAB_ENV]?.trim() || undefined;

	const restoreParentFocus = (): void => {
		const targetId = parentSurfaceId();
		if (!targetId) return;
		void focusTab(targetId).catch(() => {
			// Best effort: never let focus restoration raise an unhandled rejection.
		});
	};

	const onRunStarted = (payload: DispatchStartedPayload): void => {
		if (disposed || maxTabs === 0) return;
		if (!interactiveTty() || !isPantermControlAvailable(env)) return;
		if (openTabs.has(payload.runId)) return;
		const activeSessionId = deps.getSessionId?.() ?? null;
		if (
			!shouldOpenLaneTab(payload, {
				...(deps.agentTraits !== undefined ? { agentTraits: deps.agentTraits } : {}),
				activeSessionId,
			})
		) {
			return;
		}

		const parentId = parentSurfaceId();
		const tag = laneTabTag(activeSessionId, payload.runId);
		const spec = {
			...pantermTabLaunch(
				[
					"fleet",
					"view",
					payload.runId,
					"--follow",
					"--all",
					PANTERM_LANE_FLAG,
					...(parentId ? [PANTERM_PARENT_TAB_FLAG, parentId] : []),
					...(deps.stateDir ? ["--state-dir", deps.stateDir] : []),
				],
				{ cwd: getCwd(), title: formatLaneTabTitle(payload.agentId, payload.task, payload.runId) },
				{ env, platform, execPath, ...(entryScript !== undefined ? { entryScript } : {}) },
			),
			...(tag.length > 0 ? { tag } : {}),
		};

		// Serialize cap reconciliation and slot reservation so bursts cannot exceed MAX_CONCURRENT_LANE_TABS open tabs.
		openQueue = openQueue
			.then(async () => {
				if (disposed || openTabs.has(payload.runId)) return;
				await reconcileOpenTabs();
				if (disposed || openTabs.has(payload.runId) || openTabs.size >= maxTabs) return;
				const entry: TrackedLaneTab = { settled: false };
				openTabs.set(payload.runId, entry);
				try {
					const result = await openTab(spec);
					if (!result.ok) {
						openTabs.delete(payload.runId);
						deps.notify?.(`Could not open a lane tab: ${result.error}`);
						return;
					}
					if (disposed) {
						openTabs.delete(payload.runId);
						return;
					}
					entry.tabId = result.tabId;
					restoreParentFocus();
				} catch {
					openTabs.delete(payload.runId);
				}
			})
			.catch(() => {
				// Best effort: never propagate an unhandled rejection from lane-tab opening.
			});
	};

	const unsubscribers = [
		deps.bus.subscribe("run.started", onRunStarted),
		deps.bus.subscribe("run.completed", (payload) => markRunSettled(payload.runId)),
		deps.bus.subscribe("run.failed", (payload) => markRunSettled(payload.runId)),
		deps.bus.subscribe("run.aborted", (payload) => markRunSettled(payload.runId)),
		deps.bus.subscribe("session.ended", () => dispose()),
	];

	const dispose = (): void => {
		if (disposed) return;
		disposed = true;
		for (const unsubscribe of unsubscribers) unsubscribe();
		for (const entry of openTabs.values()) entry.settled = true;
		openTabs.clear();
	};

	return {
		activeCount: () => openTabs.size,
		dispose,
	};
}
