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
 * Never wired in headless `pancode run`, ACP, worker entry, `herdr`, or plain terminals. Every
 * control-channel failure degrades silently and never interferes with dispatch.
 */

import { userInfo } from "node:os";
import { GLYPH } from "../core/glyphs.js";
import type { TelemetryHub } from "../core/telemetry/hub.js";
import type { DispatchStartedPayload } from "../core/telemetry/live-events.js";
import { sanitizeCallTargetText } from "../lib/call-target/call-target.js";
import {
	focusPantermTab,
	isPantermControlAvailable,
	isWindowsNamedPipeChannel,
	listPantermTabs,
	type OpenPantermTabInput,
	openPantermTab,
	PANTERM_CONTROL_ENV,
	PANTERM_LANE_FLAG,
	PANTERM_PARENT_TAB_FLAG,
	PANTERM_TAB_ENV,
	type PantermTabInfo,
} from "../lib/panterm/control.js";
import { type AgentTraitLookup, isContextOperationRun } from "../session-control/worker-stream.js";

/** Hard ceiling on concurrent auto-opened PanTerm lane tabs per interactive session. */
export const MAX_CONCURRENT_LANE_TABS = 4;

const MAX_TAB_TITLE_CHARS = 44;
const VALID_WSL_TOKEN = /^[A-Za-z0-9_][\w.-]{0,63}$/u;

export interface LaneTabLaunchSpec extends OpenPantermTabInput {
	readonly cwd: string;
	readonly title: string;
	readonly program: string;
	readonly args: string[];
}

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
		input: OpenPantermTabInput,
	) => Promise<{ readonly ok: true; readonly tabId: string } | { readonly ok: false; readonly error: string }>;
	focusTab?: (tabId: string) => Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }>;
	listTabs?: () => Promise<PantermTabInfo[] | null>;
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
	const combined = label.length > 0 ? `${agent}: ${label}` : agent;
	if (combined.length <= MAX_TAB_TITLE_CHARS) return combined;
	return `${combined.slice(0, MAX_TAB_TITLE_CHARS - 1).trimEnd()}${GLYPH.ellipsis}`;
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

function wslUser(env: NodeJS.ProcessEnv): string | null {
	const fromEnv = env.USER?.trim();
	if (fromEnv && VALID_WSL_TOKEN.test(fromEnv)) return fromEnv;
	try {
		const name = userInfo().username.trim();
		if (VALID_WSL_TOKEN.test(name)) return name;
	} catch {
		// Fall back to the distribution's default user.
	}
	return null;
}

/**
 * Build the PanTerm `new` tab command so it works identically on native Linux/macOS/Windows and on
 * Windows PanTerm driving a WSL2 PanCode process.
 */
function buildLaneTabLaunchSpec(input: {
	runId: string;
	agentId: string;
	task?: string;
	cwd: string;
	stateDir?: string;
	env: NodeJS.ProcessEnv;
	platform: NodeJS.Platform;
	execPath: string;
	entryScript?: string;
}): LaneTabLaunchSpec {
	const title = formatLaneTabTitle(input.agentId, input.task, input.runId);
	const parentTabId = input.env[PANTERM_TAB_ENV]?.trim();
	const command: string[] = [input.execPath];
	if (input.entryScript && input.entryScript.length > 0 && input.entryScript !== input.execPath) {
		command.push(input.entryScript);
	}
	command.push("fleet", "view", input.runId, "--follow", "--all", PANTERM_LANE_FLAG);
	if (parentTabId && parentTabId.length > 0) {
		command.push(PANTERM_PARENT_TAB_FLAG, parentTabId);
	}
	if (input.stateDir && input.stateDir.length > 0) {
		command.push("--state-dir", input.stateDir);
	}

	const channel = (input.env[PANTERM_CONTROL_ENV] ?? "").trim();
	if (input.platform === "linux" && isWindowsNamedPipeChannel(channel)) {
		const distro = input.env.WSL_DISTRO_NAME?.trim();
		const user = wslUser(input.env);
		const wslArgs: string[] = [];
		if (distro && VALID_WSL_TOKEN.test(distro)) {
			wslArgs.push("-d", distro);
		}
		if (user !== null) {
			wslArgs.push("-u", user);
		}
		if (input.cwd.length > 0) {
			wslArgs.push("--cd", input.cwd);
		}
		wslArgs.push("--exec", "env", "TERM_PROGRAM=PanTerm", "COLORTERM=truecolor", "--", ...command);
		return {
			cwd: "",
			title,
			program: "wsl.exe",
			args: wslArgs,
		};
	}

	return {
		cwd: input.cwd,
		title,
		program: command[0] as string,
		args: command.slice(1),
	};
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
	const openTab = deps.openTab ?? ((input: OpenPantermTabInput) => openPantermTab(input, { env, platform }));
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

	const restoreParentFocus = (): void => {
		const parentTabId = env[PANTERM_TAB_ENV]?.trim();
		if (!parentTabId) return;
		void focusTab(parentTabId).catch(() => {
			// Best effort: never let focus restoration raise an unhandled rejection.
		});
	};

	const onRunStarted = (payload: DispatchStartedPayload): void => {
		if (disposed || maxTabs === 0) return;
		if (!interactiveTty() || !isPantermControlAvailable(env)) return;
		if (openTabs.has(payload.runId)) return;
		if (
			!shouldOpenLaneTab(payload, {
				...(deps.agentTraits !== undefined ? { agentTraits: deps.agentTraits } : {}),
				activeSessionId: deps.getSessionId?.() ?? null,
			})
		) {
			return;
		}

		const spec = buildLaneTabLaunchSpec({
			runId: payload.runId,
			agentId: payload.agentId,
			...(payload.task !== undefined ? { task: payload.task } : {}),
			cwd: getCwd(),
			...(deps.stateDir !== undefined ? { stateDir: deps.stateDir } : {}),
			env,
			platform,
			execPath,
			...(entryScript !== undefined ? { entryScript } : {}),
		});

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
