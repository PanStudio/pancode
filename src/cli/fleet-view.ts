// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * `pancode fleet view <runId|fleetRootId> [--follow]`.
 *
 * Given a fleet root id it renders a step index instead; see the fleet root
 * index section below for why a root cannot be rendered as a run.
 *
 * A read-only viewer for one dispatched run, built from durable state only:
 * the run ledger envelope, the run's display feed
 * (src/domains/dispatch/run-feed.ts), and the run's sealed record once
 * it settles. It shares no memory with the orchestrator and works over a plain SSH
 * session.
 *
 * Everything the viewer prints comes from `renderRunView`, a pure function over
 * a `RunViewModel`. `--follow` paints that same output into an alternate screen
 * and re-polls the feed at the monitor tool's `WAIT_POLL_MS` cadence until
 * the feed's terminal line lands; it then stays open until `q`. Without
 * `--follow` the snapshot goes to stdout and the process exits.
 *
 * Trust rules the render obeys:
 *   - The run record is checked through `readRunTrust` before any of
 *     its fields are shown. A record that fails integrity contributes its
 *     failure reason and nothing else.
 *   - Task text is operator-supplied and worker-adjacent, so it is sanitized
 *     and bounded before rendering, per the `DispatchRunIdentity` warning in
 *     src/core/telemetry/live-events.ts. Journal event details cross the same seam and
 *     get the same treatment.
 *
 * Terminal primitives come from src/engine/tui-primitives.ts, never from the
 * src/engine/tui.js barrel, and that is load-bearing. See the header of
 * tui-primitives.ts for why an edge from here to the barrel breaks the Stage 0
 * instant-shell chunk budget.
 */

import { GLYPH } from "../core/glyphs.js";
import { runSurfaceState, type SurfaceState } from "../core/views/surface-state.js";
import { pancodeStateDir } from "../core/xdg.js";
import type { LedgerSnapshot } from "../domains/dispatch/state.js";
import { readLedgerSnapshot } from "../domains/dispatch/state.js";
import type { RunEnvelope } from "../domains/dispatch/types.js";
import {
	focusPantermTab,
	isPantermControlAvailable,
	listPantermWindow,
	PANTERM_CLOSE_AFTER_RUN_FLAG,
	PANTERM_LANE_FLAG,
	PANTERM_PANE_ENV,
	PANTERM_PARENT_TAB_FLAG,
	PANTERM_TAB_ENV,
} from "../lib/panterm/control.js";
import { createTabMarkPump, type TabMarkPump } from "../lib/panterm/tab-mark-pump.js";
import { pantermTabTitle } from "../lib/panterm/thread-tabs.js";
import { followViewOwner, type ViewOwner, viewOwner } from "../lib/panterm/view-owner.js";
import { applyCliDirs, type CliDirs, parseCliDirFlag } from "./dir-flags.js";
import { fleetInspectionScope, resolveFleetRootId } from "./fleet-project-scope.js";
import {
	isCollectiveIdToken,
	parseCollectiveTarget,
	resolveAgentLedgerId,
	runCollectiveView,
} from "./fleet-view-collective.js";
import { DEFAULT_WIDTH, loadRunViewModel, MIN_WIDTH, type RunViewModel, resolveRunId } from "./fleet-view-model.js";
import { renderRunView } from "./fleet-view-render.js";
import {
	CODE_STEP_PREFIX,
	FLEET_ROOT_PREFIX,
	fleetRunsDir,
	loadCodeStepViewModel,
	loadFleetRunViewModel,
	renderCodeStepView,
	renderFleetRunView,
} from "./fleet-view-root.js";

const HELP = `pancode fleet view <runId|fleetRootId|ledgerId[:collectiveId]> [--follow] [--all]
pancode fleet view <ledgerId> --collective [<collectiveId>] [--follow | --json] [--all]
pancode fleet view <runId> --json [--all]

Follow one dispatched run from its durable state: the run ledger entry, the
run's display feed, and the run's sealed record once it settles. Or read an
agentives ledger (session id or fleet root id) directly from disk to inspect
collectives, their task graph, seats, attempts, board, verdicts, directives
and grants.

Once the run's seal verifies, the snapshot also names the model the run
requested next to the models the providers reported, the cost with its pricing
provenance, and the label the route settled with.

A code step id (code-...) a fleet root lists shows the step's settled record
and its captured command output.

  --collective [cN]  read collectives from the ledger (optionally filtered to one collective id)
  --json       print the snapshot (or collective view) as JSON
  --follow     keep tailing whole lines as they land, then stay open (q exits)
  --all        allow inspection across every project (default: this project)

Without --follow the current snapshot is printed and the command exits.
The transcript comes from <state>/runs/<runId>/feed.jsonl, which the orchestrator
writes when fleet.history.journal is on (the default). A run dispatched with it
off shows its ledger and run record but no transcript.

Given the fleet root id that \`fleet run\` prints (fleet-<hex>), this prints the
run's step index instead: one line per step with its run id and outcome. Pass
one of those run ids back to see that step.
`;

/** Journal poll cadence, matching WAIT_POLL_MS in src/tools/monitor.ts. */
const POLL_MS = 250;
/** How long a lane tab stays after its run ended, and how often it then looks whether the person has left it. */
const LANE_AUTO_CLOSE_GRACE_MS = 5_000;

/** Raw-mode Ctrl-C arrives as a byte, not as SIGINT, so the follow loop matches it. */
const QUIT_CTRL_C = String.fromCharCode(3);
const QUIT_ESCAPE = String.fromCharCode(27);

/** The run's state in the shared set (#65): working, waiting on an approval, done, or failed. */
type LaneStatus = Exclude<SurfaceState, "idle">;

interface PantermLaneFollowMode {
	readonly selfId: string;
	readonly parentTabId: string | null;
	/** Panos opened this tab, so it closes itself after the run (#68); one the person opened stays. */
	readonly closeAfterRun: boolean;
}

// ---------------------------------------------------------------------------
// Command
// ---------------------------------------------------------------------------

function fail(message: string): number {
	process.stderr.write(`pancode fleet view: ${message}\n`);
	return 2;
}

interface ParsedViewArgs {
	runId?: string;
	taskBoard?: true;
	agentsBoard?: true;
	collective: boolean;
	collectiveId?: string;
	dirs?: CliDirs;
	follow: boolean;
	all: boolean;
	json: boolean;
	help: boolean;
	pantermLane: boolean;
	closeAfterRun: boolean;
	parentTabId?: string;
}

function parseViewArgs(args: ReadonlyArray<string>): ParsedViewArgs | string {
	const parsed: ParsedViewArgs = {
		collective: false,
		follow: false,
		all: false,
		json: false,
		help: false,
		pantermLane: false,
		closeAfterRun: false,
	};
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i];
		if (arg === undefined) continue;
		if (arg === "--task-board") {
			parsed.taskBoard = true;
			continue;
		}
		if (arg === "--agents-board") {
			parsed.agentsBoard = true;
			continue;
		}
		if (arg === "--collective") {
			parsed.collective = true;
			const next = args[i + 1];
			if (next !== undefined && isCollectiveIdToken(next)) {
				parsed.collectiveId = next;
				i += 1;
			}
			continue;
		}
		if (arg === "--follow") {
			parsed.follow = true;
			continue;
		}
		if (arg === "--json") {
			parsed.json = true;
			continue;
		}
		if (arg === "--all") {
			parsed.all = true;
			continue;
		}
		if (arg === PANTERM_LANE_FLAG) {
			parsed.pantermLane = true;
			continue;
		}
		if (arg === PANTERM_CLOSE_AFTER_RUN_FLAG) {
			parsed.closeAfterRun = true;
			continue;
		}
		if (arg === PANTERM_PARENT_TAB_FLAG) {
			const next = args[i + 1];
			if (next === undefined || next.length === 0 || next.startsWith("-")) {
				return `${PANTERM_PARENT_TAB_FLAG} requires a tab id`;
			}
			parsed.parentTabId = next;
			i += 1;
			continue;
		}
		const dirFlag = parseCliDirFlag(arg, args[i + 1]);
		if (dirFlag !== null) {
			if (typeof dirFlag === "string") return dirFlag;
			parsed.dirs ??= {};
			parsed.dirs[dirFlag.role] = dirFlag.value;
			i += 1;
			continue;
		}
		if (arg === "--help" || arg === "-h") {
			parsed.help = true;
			continue;
		}
		if (arg.startsWith("-")) return `unknown flag: ${arg}`;
		if (parsed.runId !== undefined) return `unexpected argument: ${arg}`;
		parsed.runId = arg;
	}
	if (parsed.json && parsed.follow) {
		return "--json prints one snapshot; drop --follow";
	}
	return parsed;
}

function terminalWidth(): number {
	const columns = process.stdout.columns;
	return typeof columns === "number" && columns >= MIN_WIDTH ? columns : DEFAULT_WIDTH;
}

export async function runFleetView(args: ReadonlyArray<string>): Promise<number> {
	const owner = viewOwner(args);
	const parsed = parseViewArgs(owner ? args.slice(0, -1) : args);
	if (typeof parsed === "string") {
		process.stderr.write(`pancode fleet view: ${parsed}\n`);
		process.stderr.write(HELP);
		return 2;
	}
	if (parsed.help) {
		process.stdout.write(HELP);
		return 0;
	}
	applyCliDirs(parsed.dirs);
	const scope = fleetInspectionScope(parsed.all);
	if (parsed.runId === undefined) {
		process.stderr.write(HELP);
		return 2;
	}
	if (parsed.taskBoard) {
		if (!parsed.follow || parsed.json || parsed.collective || parsed.agentsBoard || !owner || parsed.runId !== owner.id)
			return fail("the task board follows its opening session");
		return (await import("./fleet-view-tasks.js")).followTaskBoard(owner);
	}
	if (parsed.agentsBoard) {
		if (!parsed.follow || parsed.json || parsed.collective || parsed.taskBoard || !owner || parsed.runId !== owner.id)
			return fail("the agents board follows its opening session");
		return (await import("./fleet-view-agents.js")).followAgentsBoard(owner);
	}
	const collectiveTarget = parseCollectiveTarget(parsed.runId);
	const requestedCollectiveId = parsed.collectiveId ?? collectiveTarget.collectiveId;
	if (parsed.collective || collectiveTarget.collectiveId !== undefined) {
		const resolvedLedger = resolveAgentLedgerId(collectiveTarget.ledgerInput);
		if (!("ledgerId" in resolvedLedger)) {
			return resolvedLedger.candidates.length === 0
				? fail(`unknown agent ledger '${collectiveTarget.ledgerInput}' (none under ${pancodeStateDir()}/agentives)`)
				: fail(
						`agent ledger id '${collectiveTarget.ledgerInput}' is ambiguous: ${resolvedLedger.candidates.slice(0, 8).join(", ")}`,
					);
		}
		return runCollectiveView({
			owner,
			ledgerId: resolvedLedger.ledgerId,
			...(requestedCollectiveId !== undefined ? { collectiveId: requestedCollectiveId } : {}),
			follow: parsed.follow,
			json: parsed.json,
			width: terminalWidth(),
		});
	}
	// A fleet root names a whole run, not a dispatched one, so it renders as the
	// step index rather than as a run. When an agentives ledger exists for the
	// fleet root, `--follow` follows its whole lines directly.
	if (parsed.runId.startsWith(FLEET_ROOT_PREFIX)) {
		const root = resolveFleetRootId(parsed.runId, scope);
		if (!("rootId" in root)) {
			const fallbackLedger = resolveAgentLedgerId(parsed.runId);
			if ("ledgerId" in fallbackLedger) {
				return runCollectiveView({
					owner,
					ledgerId: fallbackLedger.ledgerId,
					follow: parsed.follow,
					json: parsed.json,
					width: terminalWidth(),
				});
			}
			return root.candidates.length === 0
				? fail(
						`unknown fleet run '${parsed.runId}' (no record under ${fleetRunsDir()}); run 'pancode fleet list' to list roots`,
					)
				: fail(`fleet root id '${parsed.runId}' is ambiguous: ${root.candidates.slice(0, 8).join(", ")}`);
		}
		if (parsed.follow) {
			const ledgerForRoot = resolveAgentLedgerId(root.rootId);
			if ("ledgerId" in ledgerForRoot) {
				return runCollectiveView({
					owner,
					ledgerId: ledgerForRoot.ledgerId,
					follow: true,
					json: parsed.json,
					width: terminalWidth(),
				});
			}
		}
		const fleetModel = loadFleetRunViewModel(root.rootId, { scope });
		if (fleetModel === null) return fail(`unknown fleet run '${root.rootId}'; run 'pancode fleet list' to list roots`);
		if (parsed.json) return fail("--json takes a run id; view the fleet root without it to list its step run ids");
		if (parsed.follow) {
			process.stderr.write("pancode fleet view: --follow applies to a run id, not a fleet root; printing the index\n");
		}
		process.stdout.write(`${renderFleetRunView(fleetModel, terminalWidth()).join("\n")}\n`);
		return 0;
	}
	let resolved = resolveRunId(parsed.runId, scope);
	if (!("runId" in resolved) && resolved.candidates.length === 0 && parsed.pantermLane) {
		// Background ledger persistence after run.started can lag tab launch by a moment; retry briefly.
		for (let attempt = 0; attempt < 20; attempt += 1) {
			await new Promise<void>((resolveDelay) => {
				setTimeout(resolveDelay, 100);
			});
			resolved = resolveRunId(parsed.runId, scope);
			if ("runId" in resolved || resolved.candidates.length > 0) break;
		}
	}
	if (!("runId" in resolved) && parsed.runId.startsWith(CODE_STEP_PREFIX)) {
		const step = loadCodeStepViewModel(parsed.runId, scope);
		if (step !== null) {
			if (parsed.follow) return fail("a code step has settled; drop --follow");
			if (parsed.json) process.stdout.write(`${JSON.stringify(step, null, 2)}\n`);
			else process.stdout.write(`${renderCodeStepView(step, terminalWidth()).join("\n")}\n`);
			return 0;
		}
	}
	if (!("runId" in resolved)) {
		const resolvedLedger = resolveAgentLedgerId(parsed.runId);
		if ("ledgerId" in resolvedLedger) {
			return runCollectiveView({
				owner,
				ledgerId: resolvedLedger.ledgerId,
				follow: parsed.follow,
				json: parsed.json,
				width: terminalWidth(),
			});
		}
		if (resolvedLedger.candidates.length > 0) {
			return fail(`agent ledger id '${parsed.runId}' is ambiguous: ${resolvedLedger.candidates.slice(0, 8).join(", ")}`);
		}
		return resolved.candidates.length === 0
			? fail(
					`unknown run '${parsed.runId}' (not in the run ledger under ${pancodeStateDir()}); run 'pancode fleet status' to list runs`,
				)
			: fail(`run id '${parsed.runId}' is ambiguous: ${resolved.candidates.slice(0, 8).join(", ")}`);
	}
	const runId = resolved.runId;
	const snapshot = loadRunViewModel(runId, { scope });
	if (snapshot === null) return fail(`unknown run '${runId}'; run 'pancode fleet status' to list runs`);
	if (parsed.json) {
		process.stdout.write(`${JSON.stringify(snapshot, null, 2)}\n`);
		return 0;
	}

	// A non-TTY stdout has no alternate screen and no keypresses, so --follow
	// there would spin without ever being readable or quittable. Print the
	// snapshot and say why, rather than hanging a pipe.
	if (!parsed.follow || process.stdout.isTTY !== true || process.stdin.isTTY !== true) {
		if (parsed.follow) {
			process.stderr.write("pancode fleet view: --follow needs an interactive terminal; printing a snapshot\n");
		}
		process.stdout.write(`${renderRunView(snapshot, terminalWidth()).join("\n")}\n`);
		return 0;
	}
	const laneMode = resolvePantermLaneFollowMode(parsed, process.env);
	return followRun(runId, scope, laneMode, owner);
}

function resolvePantermLaneFollowMode(
	parsed: Pick<ParsedViewArgs, "pantermLane" | "parentTabId" | "closeAfterRun">,
	env: NodeJS.ProcessEnv,
): PantermLaneFollowMode | null {
	if (!parsed.pantermLane) return null;
	if (!isPantermControlAvailable(env)) return null;
	const selfId = env[PANTERM_PANE_ENV]?.trim() || env[PANTERM_TAB_ENV]?.trim();
	if (!selfId) return null;
	const parentTabId = parsed.parentTabId?.trim() ?? "";
	return {
		selfId,
		parentTabId: parentTabId.length > 0 ? parentTabId : null,
		closeAfterRun: parsed.closeAfterRun,
	};
}

function isCleanSuccess(model: RunViewModel): boolean {
	if (!model.terminal) return false;
	if (model.record === undefined) return false;
	if (model.outcome !== "succeeded" && model.outcome !== "completed") return false;
	if (model.gate !== undefined) return false;
	if (model.evidence.startsWith("RUN SEAL FAILED")) return false;
	return true;
}

function laneStatusOf(model: RunViewModel | null): LaneStatus {
	if (model === null) return "failed";
	const state = runSurfaceState({
		ended: model.terminal,
		clean: isCleanSuccess(model),
		needsInput: model.needsInput,
	});
	return state === "idle" ? "working" : state;
}

async function laneSelected(id: string, activePane = true): Promise<boolean | null> {
	const listed = await listPantermWindow();
	if (!listed.ok) return null;
	const self = listed.surfaces.find((surface) => surface.id === id);
	if (!self) return null;
	return (
		!self.hidden && (!activePane || self.focused) && listed.surfaces.some((tab) => tab.id === self.tabId && tab.focused)
	);
}

function laneFooterHint(status: LaneStatus, lane: PantermLaneFollowMode): string {
	const panos = lane.parentTabId !== null ? `p to focus Panos ${GLYPH.sep} ` : "";
	const closes = lane.closeAfterRun ? `this tab closes when you leave it ${GLYPH.sep} ` : "";
	switch (status) {
		case "working":
			return `following${GLYPH.ellipsis} ${panos}q to quit`;
		case "waiting":
			return `approval needed in Panos. ${panos}q to quit`;
		case "done":
			return `run finished. ${closes}${panos}q or Enter to close`;
		case "failed":
			return `run failed or needs review. ${closes}${panos}q to close`;
	}
}

/**
 * Alternate-screen follow loop on the PanCode terminal-engine primitives. The
 * component is a plain line source over the same pure renderer the snapshot
 * path uses, so the two surfaces cannot drift.
 */
async function followRun(
	runId: string,
	scope: ReturnType<typeof fleetInspectionScope>,
	laneMode: PantermLaneFollowMode | null,
	owner: ViewOwner | undefined,
): Promise<number> {
	const { PassiveProcessTerminal, TuiAltScreen } = await import("../engine/tui-primitives.js");
	const terminal = new PassiveProcessTerminal();
	const tui = new TuiAltScreen(terminal, undefined, undefined, {
		// #437: confirm copies through a system clipboard tool instead of a bare OSC 52.
		copySelection: (text) =>
			import("../engine/clipboard.js")
				.then(({ copyToSystemClipboard }) => copyToSystemClipboard(text, (sequence) => terminal.write(sequence)))
				.catch(() => "Copy failed: clipboard module did not load"),
	});
	// A follow polls every POLL_MS; runs.json is parsed again only when it changed, so an idle follow stays off the CPU
	// at the 1000-row cap (FL-24).
	let ledger: LedgerSnapshot | null = null;
	const rows = (): ReadonlyArray<RunEnvelope> => {
		ledger = readLedgerSnapshot(ledger);
		return ledger.runs;
	};
	let model = loadRunViewModel(runId, { scope, ledger: rows });
	let following = model?.terminal !== true;
	let currentLaneStatus: LaneStatus = laneStatusOf(model);

	const view = {
		render(width: number): string[] {
			if (model === null) return [`run ${runId} left the ledger.`];
			const lines = renderRunView(model, width);
			lines.push("");
			lines.push(
				laneMode !== null
					? laneFooterHint(currentLaneStatus, laneMode)
					: following
						? `following${GLYPH.ellipsis} q to quit`
						: "run finished. q to quit",
			);
			return lines;
		},
		invalidate(): void {},
	};
	tui.addChild(view);

	return await new Promise<number>((resolve) => {
		let settled = false;
		let autoCloseTimer: ReturnType<typeof setTimeout> | null = null;
		let lastEmittedTitle: string | null = null;
		let wasAwaitingApproval = false;
		const tabMarkPump: TabMarkPump | null =
			laneMode !== null ? createTabMarkPump(laneMode.selfId, process.env, { reassertAfterUncertain: true }) : null;

		const emitTitle = (): void => {
			if (laneMode === null) return;
			const nextTitle = pantermTabTitle(model?.task || "Worker view");
			if (nextTitle.length === 0 || nextTitle === lastEmittedTitle) return;
			lastEmittedTitle = nextTitle;
			terminal.write(`\u001B]0;${nextTitle}\u0007`);
		};

		const focusParentIfSelected = (): void => {
			if (laneMode === null || laneMode.parentTabId === null) return;
			const parentTabId = laneMode.parentTabId;
			void laneSelected(laneMode.selfId).then((selected) => {
				if (selected && !settled) void focusPantermTab(parentTabId);
			});
		};

		/** Ended, or gone from the ledger: either way nothing more will show here. */
		const runEnded = (): boolean => model === null || model.terminal;

		const cancelAutoClose = (): void => {
			if (autoCloseTimer !== null) clearTimeout(autoCloseTimer);
			autoCloseTimer = null;
		};

		// #68: the tab closes once the run has ended, clean or not, and the person is not looking at it. A tab being
		// viewed is asked again each grace period, so it closes after the person leaves it, not never.
		const scheduleAutoClose = (): void => {
			if (laneMode?.closeAfterRun !== true || autoCloseTimer !== null || settled) return;
			autoCloseTimer = setTimeout(() => {
				autoCloseTimer = null;
				void laneSelected(laneMode.selfId, false)
					.then((selected) => {
						if (settled || !runEnded()) return;
						if (selected === false) finish();
						else scheduleAutoClose();
					})
					.catch(() => {
						// The window did not answer; ask again after the next grace period.
						scheduleAutoClose();
					});
			}, LANE_AUTO_CLOSE_GRACE_MS);
			autoCloseTimer.unref?.();
		};

		const syncLaneState = (): void => {
			if (laneMode === null) return;
			const nextStatus = laneStatusOf(model);
			currentLaneStatus = nextStatus;
			emitTitle();
			// Best effort: a window that does not answer leaves the tab unmarked, never the view broken.
			tabMarkPump?.set(nextStatus);
			if (nextStatus === "waiting" && !wasAwaitingApproval) {
				wasAwaitingApproval = true;
				focusParentIfSelected();
			} else if (nextStatus !== "waiting") {
				wasAwaitingApproval = false;
			}
			if (runEnded()) scheduleAutoClose();
			else cancelAutoClose();
		};

		const timer = setInterval(() => {
			model = loadRunViewModel(runId, { scope, ledger: rows });
			if (model?.terminal === true) following = false;
			syncLaneState();
			tui.requestRender();
		}, POLL_MS);

		const finish = (): void => {
			if (settled) return;
			settled = true;
			clearInterval(timer);
			stopOwner();
			cancelAutoClose();
			tabMarkPump?.stop();
			removeInput();
			tui.stop();
			resolve(0);
		};

		const removeInput = tui.addInputListener((data: string) => {
			// The terminal is in raw mode, so Ctrl-C arrives as a byte rather than
			// as SIGINT and has to be honored here.
			if (data === "q" || data === QUIT_CTRL_C || data === QUIT_ESCAPE) {
				finish();
				return { consume: true };
			}
			if (laneMode !== null) {
				if ((data === "\r" || data === "\n") && currentLaneStatus === "done") {
					finish();
					return { consume: true };
				}
				if ((data === "p" || data === "P") && laneMode.parentTabId !== null) {
					void focusPantermTab(laneMode.parentTabId).catch(() => {});
					return { consume: true };
				}
			}
			return undefined;
		});

		const stopOwner = followViewOwner(owner, finish);
		tui.start();
		syncLaneState();
		tui.requestRender();
	});
}
