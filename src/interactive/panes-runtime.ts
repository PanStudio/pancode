// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The one implementation of `PanesOperations`, shared by `/panes` and the
 * `panes` orchestrator tool.
 *
 * Two rules run through it. Presets probe their binary through the toolchain
 * ladder *before* the pane is split: `openUtilityPane` delivers its command by
 * sending `exec <argv>` into the pane's shell, so a binary that is not there
 * kills the pane the instant it appears, and the operator sees a flicker
 * instead of an install hint. Every
 * mutation is scoped to panes PanCode created, because the contract's registry
 * refuses anything else.
 *
 * `show` targets running dispatches, not panes: it resolves a fuzzy agent id
 * or run-id prefix against the live dispatch snapshot and points the shared
 * watch pane at the match, under the one policy decision in
 * `pane-policy.ts`. There is no per-run pane inventory to search any more.
 */

import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { PancodeSettings } from "../core/config.js";
import { makeDirectorySync } from "../core/make-directory.js";
import { safeResourceWrite } from "../core/safe-resource-write.js";
import { pancodeStateDir, resolvePancodeDirs } from "../core/xdg.js";
import type { DispatchSnapshot } from "../domains/dispatch/contract.js";
import { newestRunFeedRunId } from "../domains/dispatch/run-feed.js";
import { clampDockShare, clampPaneShare, DOCK_SLOTS } from "../domains/panes/dock-controller.js";
import {
	type MuxContract,
	type MuxOpenedPaneRef,
	type MuxOpenUtilityPaneRequest,
	type MuxPanePlacement,
	type MuxPaneRecord,
	NO_ANCHOR_BACKGROUND_REFUSAL,
	PANE_PLACEMENTS,
} from "../domains/panes/index.js";
import {
	PANES_PRESETS,
	PANES_VIEWS,
	type PanesBoardController,
	type PanesBoardResult,
	type PanesDockReport,
	type PanesFilesResult,
	type PanesInventoryEntry,
	type PanesOpenResult,
	type PanesOperations,
	type PanesShowResult,
	type PanesStatus,
	type PanesWatchController,
	type PanesYaziController,
	type PanesYaziStatus,
	resolvePanesPresetId,
} from "../domains/panes/operations.js";
import {
	logsViewerCommand,
	paneCommandRunnerArgv,
	serializePaneSandboxPolicy,
} from "../domains/panes/viewer-command.js";
import { resolveBinary } from "../tools/executables.js";
import { type PaneWatchSource, paneWatchDecision } from "./pane-policy.js";
import {
	checkOpenNames,
	createPanesLayoutOperations,
	matchFuzzyPeerPane,
	paneDisplayName,
	resolvePaneCwd,
	validatePaneName,
} from "./panes-runtime/layout.js";
import { createPanesPeerOperations } from "./panes-runtime/peers.js";

export interface PanesRuntimeDeps {
	mux: MuxContract;
	getSettings: () => Readonly<PancodeSettings>;
	/** Live dispatch state, used to turn a fuzzy agent id into a run id. */
	getDispatchSnapshot: () => DispatchSnapshot;
	getCwd: () => string;
	/** Admission before an external peer can read the workspace. */
	agentRefusal?: () => string | null;
	/** Injection seam for tests; production uses the toolchain ladder. */
	resolveBinaryPath?: (name: string) => string | null;
	/** State directory override for tests. */
	stateDir?: () => string;
	/** Newest run whose display feed exists, for the `logs` preset. */
	newestFeedRunId?: () => string | null;
}

/** Why there is no pane layer, in the operator's terms. */
function unavailableReason(mux: MuxContract): string {
	const reason = mux.detection().reason;
	return `terminal panes are not available in this session: ${reason}. Start \`pancode\` in a terminal to open its pane host`;
}

function inventory(records: ReadonlyArray<MuxPaneRecord>): ReadonlyArray<PanesInventoryEntry> {
	return records.map((record) => ({
		paneId: record.ref.paneId,
		tabId: record.ref.tabId,
		purpose: record.purpose,
		label: paneDisplayName(record),
		adopted: record.adopted === true,
	}));
}

type SingletonDockView = "files" | "workers" | "board";

/** Validate and open one of the three singleton dock views (`files`, `workers`, `board`), honoring background & share. */
async function openSingletonDockView(
	view: SingletonDockView,
	request: Parameters<PanesOperations["open"]>[0],
	resolvedCwd: string,
	deps: {
		mux: MuxContract;
		baseCwd: string;
		unavailableReason: () => string;
		openFiles: (
			once: boolean,
			options?: { hidden?: boolean; share?: number },
		) => Promise<Exclude<PanesFilesResult, { status: "closed" } | { status: "hidden" }>>;
		watchController: PanesWatchController | null;
		boardController: PanesBoardController | null;
	},
): Promise<PanesOpenResult> {
	if (request.name !== undefined && request.name.trim().toLowerCase() !== view) {
		return { status: "refused", reason: `the ${view} view is a singleton dock named '${view}'` };
	}
	if (request.tab !== undefined) {
		return { status: "refused", reason: `the ${view} dock cannot be placed in a named tab` };
	}
	if (request.cwd !== undefined) {
		const baseResolved = resolvePaneCwd(".", deps.baseCwd);
		if (baseResolved.ok && resolvedCwd !== baseResolved.cwd) {
			return {
				status: "refused",
				reason: `the ${view} dock follows the session workspace and does not accept cwd`,
			};
		}
	}
	const nativeWhere = view === "files" ? "below" : "beside";
	if (request.where !== undefined && request.where !== nativeWhere && request.where !== "background") {
		return {
			status: "refused",
			reason: `the ${view} dock opens ${nativeWhere} PanCode or in background (where=${nativeWhere}|background)`,
		};
	}
	const hidden = request.where === "background";
	const clampedDockShare = request.share !== undefined ? clampDockShare(request.share) : undefined;
	const dockShareAfter = (): number | undefined =>
		clampedDockShare !== undefined
			? (deps.mux.docks().find((d) => d.slot === view)?.targetShare ?? clampedDockShare)
			: undefined;
	if (view === "files") {
		const result = await deps.openFiles(request.once === true, {
			...(hidden ? { hidden: true } : {}),
			...(clampedDockShare !== undefined ? { share: clampedDockShare } : {}),
		});
		if (result.status === "opened") {
			const actualShare = dockShareAfter();
			return {
				status: "opened",
				label: "files",
				...(hidden ? { where: "background" } : {}),
				...(actualShare !== undefined ? { share: actualShare } : {}),
				paneId: result.paneId,
				existing: result.existing,
				...(result.revealed ? { revealed: true } : {}),
			};
		}
		if (result.status === "missing-binary") return { ...result, preset: "files" };
		return result;
	}
	if (!deps.mux.available()) return { status: "unavailable", reason: deps.unavailableReason() };
	const controller = view === "workers" ? deps.watchController : deps.boardController;
	if (controller === null) {
		return {
			status: "unavailable",
			reason:
				view === "workers"
					? "the workers pane is not wired in this session"
					: "the board dock is not wired in this session",
		};
	}
	if (hidden && deps.mux.detection().self.paneId === null) {
		return { status: "refused", reason: NO_ANCHOR_BACKGROUND_REFUSAL };
	}
	const opened = await controller.ensureOpen({
		...(hidden ? { hidden: true } : {}),
		...(clampedDockShare !== undefined ? { share: clampedDockShare } : {}),
	});
	if (!opened) return { status: "unavailable", reason: `could not open the ${view} pane` };
	const actualShare = dockShareAfter();
	return {
		status: "opened",
		label: view,
		...(hidden ? { where: "background" } : {}),
		...(actualShare !== undefined ? { share: actualShare } : {}),
		paneId: null,
	};
}

/** Strip mux-internal tab/workspace ids so an opened pane ref spreads straight into `PanesOpenResult`. */
const openedPlacement = ({ tabId: _tabId, workspaceId: _workspaceId, ...opened }: MuxOpenedPaneRef) => opened;

/** Open a sandboxed command pane through PanCode's internal `_run` runner and one-shot 0600 spec file. */
async function openCommandPane(
	request: Parameters<PanesOperations["open"]>[0] & { command: string },
	resolved: {
		cwd: string;
		name?: string;
		where?: MuxPanePlacement;
		tab?: string;
		share?: number;
	},
	deps: {
		mux: MuxContract;
		stateDir: () => string;
		beginPendingOpen: (label: string) => string;
		endPendingOpen: (id: string) => void;
		openUtility: (
			request: Omit<MuxOpenUtilityPaneRequest, "onRefused">,
		) => Promise<MuxOpenedPaneRef | { refused: string } | null>;
	},
): Promise<PanesOpenResult> {
	if (request.command.trim().length === 0) {
		return { status: "refused", reason: "command cannot be empty" };
	}
	if (resolved.name === undefined) {
		return { status: "refused", reason: "command panes require name" };
	}
	if (!deps.mux.available()) return { status: "unavailable", reason: unavailableReason(deps.mux) };
	const collision = await checkOpenNames(deps.mux, resolved.name, resolved.tab);
	if (collision !== null) return { status: "refused", reason: collision };
	const runsDir = join(deps.stateDir(), "mux", "runs");
	makeDirectorySync(runsDir, 0o700);
	const specPath = join(runsDir, `${randomUUID()}.json`);
	safeResourceWrite(
		specPath,
		`${JSON.stringify({
			command: request.command,
			cwd: resolved.cwd,
			...(request.shellSandbox !== undefined ? { shellSandbox: serializePaneSandboxPolicy(request.shellSandbox) } : {}),
			...(request.resourceLimits !== undefined ? { resourceLimits: request.resourceLimits } : {}),
		})}\n`,
		{ mode: 0o600 },
	);
	const pendingId = deps.beginPendingOpen(resolved.name);
	let opened = false;
	try {
		const ref = await deps.openUtility({
			argv: paneCommandRunnerArgv(specPath),
			cwd: resolved.cwd,
			label: resolved.name,
			name: resolved.name,
			title: resolved.name,
			kind: "command",
			...(resolved.where !== undefined ? { where: resolved.where } : {}),
			...(resolved.tab !== undefined ? { tab: resolved.tab } : {}),
			...(resolved.share !== undefined ? { share: resolved.share } : {}),
		});
		if (ref === null) return { status: "unavailable", reason: `pane host refused to open ${resolved.name}` };
		if ("refused" in ref) return { status: "refused", reason: ref.refused };
		opened = true;
		return {
			status: "opened",
			label: resolved.name,
			name: resolved.name,
			...(resolved.tab !== undefined ? { tab: resolved.tab } : {}),
			...(resolved.where !== undefined ? { where: resolved.where } : {}),
			...openedPlacement(ref),
		};
	} finally {
		deps.endPendingOpen(pendingId);
		if (!opened) {
			try {
				rmSync(specPath, { force: true });
			} catch {
				// Best-effort cleanup of the unused spec file.
			}
		}
	}
}

export function createPanesRuntime(deps: PanesRuntimeDeps): PanesOperations {
	const probe = deps.resolveBinaryPath ?? resolveBinary;
	const stateDir = deps.stateDir ?? pancodeStateDir;
	let yaziController: PanesYaziController | null = null;
	let watchController: PanesWatchController | null = null;
	let boardController: PanesBoardController | null = null;
	let nextPendingOpen = 0;
	const pendingOpens = new Map<string, PanesInventoryEntry>();
	const beginPendingOpen = (label: string): string => {
		nextPendingOpen += 1;
		const id = `pending:${nextPendingOpen}`;
		pendingOpens.set(id, {
			paneId: id,
			tabId: "pending",
			purpose: "utility",
			label,
			adopted: false,
			pending: true,
		});
		return id;
	};
	const closedYaziStatus = (): PanesYaziStatus => ({
		mode: "closed",
		paneId: null,
		paneCwd: null,
		lastLineAt: null,
		droppedLines: 0,
	});

	/**
	 * Resolve one operator- or model-supplied target to a live dispatched run.
	 *
	 * Fuzzy agent id first, then runId prefix, most recent run winning: "the
	 * tester" is what an operator types; a run id is what a tool call carries.
	 * Retrying runs count as live; the watch pane shows them coming back.
	 */
	const matchRun = (target: string): { runId: string; agentId: string; status: string } | null => {
		const needle = target.trim().toLowerCase();
		if (needle.length === 0) return null;
		const snapshot = deps.getDispatchSnapshot();
		const live = [
			...snapshot.running.map((run) => ({ runId: run.runId, agentId: run.agentId, status: "running" })),
			...snapshot.retrying.map((run) => ({ runId: run.runId, agentId: run.agentId, status: "retrying" })),
		];
		// Newest first, so "the tester" means the tester the operator just started.
		const newestFirst = [...live].reverse();
		const byAgent = newestFirst.find((run) => run.agentId.toLowerCase().includes(needle));
		if (byAgent) return byAgent;
		return newestFirst.find((run) => run.runId.toLowerCase().startsWith(needle)) ?? null;
	};

	/**
	 * The program a preset probes for, or null when it needs none. Windows has
	 * no `tail`, its PATH `bash` is the WSL launcher, and herdr's pane shell
	 * there is already PowerShell, which is what the shell preset opens. The
	 * logs pane runs this install's own viewer, so there is nothing to probe.
	 */
	const presetBinary = (presetId: string, binary: string): string | null => {
		if (presetId === "logs") return null;
		if (process.platform !== "win32") return binary;
		if (presetId === "shell") return null;
		return binary;
	};

	/** argv for one preset, once its binary has been found. */
	const presetArgv = (presetId: string, binaryPath: string): ReadonlyArray<string> | null => {
		if (presetId === "shell") return process.platform === "win32" ? [] : [binaryPath, "-l"];
		if (presetId === "logs") {
			const runId = (deps.newestFeedRunId ?? (() => newestRunFeedRunId(stateDir())))();
			if (runId === null) return null;
			// The formatted viewer on every platform, pinned to this install and this session's directories, so the pane
			// reads the same feed and the same outputDetail= the TUI writes.
			return logsViewerCommand(runId, { dirs: { ...resolvePancodeDirs(), state: stateDir() } });
		}
		return null;
	};

	/**
	 * One utility pane through the mux contract. A placement refusal (PanCode would fall under its 60-column floor
	 * with no dock column to stack under) comes back as the refusal's own words; any other null is the host's.
	 */
	const openUtility = async (
		request: Omit<MuxOpenUtilityPaneRequest, "onRefused">,
	): Promise<MuxOpenedPaneRef | { refused: string } | null> => {
		let refused: string | null = null as string | null;
		const ref = await deps.mux.openUtilityPane({
			...request,
			onRefused: (reason) => {
				refused = reason;
			},
		});
		if (ref !== null) return ref;
		return refused === null ? null : { refused };
	};

	const show = async (target: string, source: PaneWatchSource): Promise<PanesShowResult> => {
		if (!deps.mux.available()) return { status: "unavailable", reason: unavailableReason(deps.mux) };
		const match = matchRun(target);
		if (match === null) {
			// The candidate list is what turns a miss into a next step: it names
			// the runs that are actually live right now.
			const snapshot = deps.getDispatchSnapshot();
			const candidates = [
				...new Set([...snapshot.running.map((run) => run.agentId), ...snapshot.retrying.map((run) => run.agentId)]),
			];
			return { status: "not-found", target, candidates };
		}
		const decision = paneWatchDecision({ source, runStatus: match.status });
		if (!decision.open) return { status: "refused", reason: decision.reason };
		if (watchController === null) {
			return { status: "unavailable", reason: "the watch pane is not wired in this session" };
		}
		const watched = await watchController.watch(match.runId);
		if (watched.status !== "watching") return { status: "unavailable", reason: watched.reason };
		return { status: "watching", runId: match.runId, agentId: match.agentId, opened: watched.opened };
	};

	/**
	 * The files pane's open half, shared by `/files`, `/panes open files`, the
	 * keybinding, and the model tool. The settings gate and the missing-engine
	 * message live here so every door says the same thing.
	 */
	const openFiles = async (
		once: boolean,
		options: { hidden?: boolean; share?: number } = {},
	): Promise<Exclude<PanesFilesResult, { status: "closed" } | { status: "hidden" }>> => {
		const preset = PANES_PRESETS[0];
		if (!deps.getSettings().interface.panes.files.enabled) {
			return { status: "refused", reason: "the files pane is disabled by interface.panes.files.enabled" };
		}
		if (!yaziController) {
			return { status: "unavailable", reason: "the files pane return path is not ready" };
		}
		if (options.hidden && !deps.mux.available()) {
			return { status: "unavailable", reason: unavailableReason(deps.mux) };
		}
		if (options.hidden && deps.mux.detection().self.paneId === null) {
			return { status: "refused", reason: NO_ANCHOR_BACKGROUND_REFUSAL };
		}
		const pendingId = beginPendingOpen(preset.id);
		try {
			const openArgs = {
				...(once ? { once: true } : {}),
				...(options.hidden ? { hidden: true } : {}),
				...(options.share !== undefined ? { share: options.share } : {}),
			};
			const result = await yaziController.open(Object.keys(openArgs).length > 0 ? openArgs : undefined);
			if (result.status === "opened") {
				return {
					status: "opened",
					paneId: result.paneId,
					existing: result.existing,
					...(result.revealed ? { revealed: true } : {}),
				};
			}
			if (result.status === "missing-binary") {
				return {
					status: "missing-binary",
					binary: result.binary,
					installHint: preset.installHint,
					// The engine's own resolution sentence, prefixed with the surface it
					// serves: an operator who typed `/files` should not have to know the
					// name of the program to read the answer.
					detail: `the files pane engine is not available: ${result.detail}`,
				};
			}
			return {
				status: result.status === "profile-error" ? "refused" : "unavailable",
				reason: result.reason,
			};
		} finally {
			pendingOpens.delete(pendingId);
		}
	};

	// Single FIFO mutex serializing every namespace mutation (open, rename, park, wake, close)
	// so concurrent opens, renames, or tab recreations can never race into duplicate names or tabs.
	let namespaceQueue: Promise<unknown> = Promise.resolve();
	const serializeNamespace = <T>(task: () => Promise<T>): Promise<T> => {
		const run = namespaceQueue.then(task, task);
		namespaceQueue = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	};

	const peerOps = createPanesPeerOperations({
		mux: deps.mux,
		getSettings: deps.getSettings,
		getCwd: deps.getCwd,
		...(deps.agentRefusal ? { agentRefusal: deps.agentRefusal } : {}),
		probe,
		unavailableReason: () => unavailableReason(deps.mux),
		matchOwnedPane: matchFuzzyPeerPane,
		beginPendingOpen,
		endPendingOpen: (id) => {
			pendingOpens.delete(id);
		},
		openUtility,
	});

	const docks = async (): Promise<ReadonlyArray<PanesDockReport>> => {
		const settings = deps.getSettings();
		const reports: PanesDockReport[] = [];
		for (const slot of DOCK_SLOTS) {
			const state = deps.mux.dockVisibility(slot);
			let detail: string | undefined;
			if (slot === "files" && state === "closed" && !settings.interface.panes.files.enabled) {
				detail = "interface.panes.files.enabled is false";
			}
			reports.push({ slot, state, ...(detail === undefined ? {} : { detail }) });
		}
		return reports;
	};

	const layoutOps = createPanesLayoutOperations({
		mux: deps.mux,
		unavailableReason: () => unavailableReason(deps.mux),
		docks,
		serializeNamespace,
		getYazi: () => yaziController,
		getWatch: () => watchController,
		getBoard: () => boardController,
	});

	return {
		...layoutOps,

		async files(action): Promise<PanesFilesResult> {
			if (action === "close") {
				await yaziController?.close();
				return { status: "closed" };
			}
			if (action === "hide" || (action === "toggle" && yaziController?.visibility() === "visible")) {
				const hidden = await yaziController?.hide();
				if (hidden === undefined) return { status: "unavailable", reason: "the files pane is not open" };
				return hidden.status === "hidden" ? { status: "hidden" } : { status: "unavailable", reason: hidden.reason };
			}
			return openFiles(action === "pick");
		},

		docks,

		status(): PanesStatus {
			const detection = deps.mux.detection();
			const settings = deps.getSettings();
			const panes = settings.interface.panes;
			return {
				available: deps.mux.available(),
				reason: detection.reason,
				settings: {
					layout: panes.layout,
					journal: settings.fleet.history.journal,
					yazi: { ...panes.files },
				},
				yazi: yaziController?.status() ?? closedYaziStatus(),
				docks: deps.mux.docks().map((dock) => ({
					slot: dock.slot,
					paneId: dock.paneId,
					targetShare: dock.targetShare,
					hidden: dock.hidden,
				})),
				panes: [...inventory(deps.mux.list()), ...pendingOpens.values()],
			};
		},

		show(target: string): Promise<PanesShowResult> {
			// The slash command and the tool share this implementation; the policy
			// treats both as operator pull, so the source only matters for logs.
			return show(target, "slash");
		},

		open(request): Promise<PanesOpenResult> {
			return serializeNamespace(async () => {
				const baseCwd = deps.getCwd();
				const cwdResolved = resolvePaneCwd(request.cwd, baseCwd);
				if (!cwdResolved.ok) return { status: "refused", reason: cwdResolved.reason };
				const cwd = cwdResolved.cwd;
				if (request.where !== undefined && !(PANE_PLACEMENTS as ReadonlyArray<string>).includes(request.where)) {
					return { status: "refused", reason: `where must be one of ${PANE_PLACEMENTS.join(", ")}` };
				}
				if (
					request.share !== undefined &&
					(!Number.isFinite(request.share) || request.share <= 0.05 || request.share >= 0.95)
				) {
					return { status: "refused", reason: "share must be a number between 0.05 and 0.95" };
				}
				const requestedView = request.view ?? request.preset;
				if (request.command !== undefined && (requestedView !== undefined || request.argv !== undefined)) {
					return { status: "refused", reason: "specify either command or view, not both" };
				}
				if (requestedView === "files" || requestedView === "workers" || requestedView === "board") {
					return await openSingletonDockView(requestedView, request, cwd, {
						mux: deps.mux,
						baseCwd,
						unavailableReason: () => unavailableReason(deps.mux),
						openFiles,
						watchController,
						boardController,
					});
				}

				let resolvedTab: string | undefined;
				if (request.tab !== undefined) {
					const checked = validatePaneName(request.tab);
					if (!checked.ok) return { status: "refused", reason: `invalid tab: ${checked.reason}` };
					resolvedTab = checked.name;
				}
				if (request.where === "tab" && resolvedTab === undefined) {
					return { status: "refused", reason: "where=tab requires tab" };
				}
				if (request.where === "background" && resolvedTab !== undefined) {
					return { status: "refused", reason: "tab cannot be combined with where=background" };
				}
				let validatedName: string | undefined;
				if (request.name !== undefined) {
					const checked = validatePaneName(request.name);
					if (!checked.ok) return { status: "refused", reason: checked.reason };
					validatedName = checked.name;
				}
				const appliedShare = request.share !== undefined ? clampPaneShare(request.share) : undefined;
				if (request.command !== undefined) {
					return await openCommandPane(
						{ ...request, command: request.command },
						{
							cwd,
							...(validatedName !== undefined ? { name: validatedName } : {}),
							...(request.where !== undefined ? { where: request.where } : {}),
							...(resolvedTab !== undefined ? { tab: resolvedTab } : {}),
							...(appliedShare !== undefined ? { share: appliedShare } : {}),
						},
						{
							mux: deps.mux,
							stateDir,
							beginPendingOpen,
							endPendingOpen: (id) => {
								pendingOpens.delete(id);
							},
							openUtility,
						},
					);
				}
				if (requestedView !== undefined) {
					const presetId = resolvePanesPresetId(requestedView);
					const preset = presetId === null ? undefined : PANES_PRESETS.find((entry) => entry.id === presetId);
					if (!preset) {
						return { status: "refused", reason: `unknown view: ${requestedView} (use one of ${PANES_VIEWS.join(", ")})` };
					}
					if (!deps.mux.available()) return { status: "unavailable", reason: unavailableReason(deps.mux) };
					const effectiveName = validatedName ?? preset.id;
					if (
						validatedName === undefined &&
						request.where === undefined &&
						resolvedTab === undefined &&
						appliedShare === undefined
					) {
						// Unnamed singleton preset open: focus the existing live pane of the same default name if present.
						const live = deps.mux
							.list()
							.find((record) => record.purpose === "utility" && paneDisplayName(record).toLowerCase() === preset.id);
						if (live) {
							await deps.mux.unzoomSelf();
							await deps.mux.focusPane(live.ref.paneId);
							return { status: "opened", label: preset.id, paneId: live.ref.paneId, existing: true };
						}
					}
					const collision = await checkOpenNames(deps.mux, effectiveName, resolvedTab);
					if (collision !== null) return { status: "refused", reason: collision };
					const binary = presetBinary(preset.id, preset.binary);
					const binaryPath = binary === null ? "" : probe(binary);
					if (binaryPath === null) {
						const missing = binary ?? preset.binary;
						return {
							status: "missing-binary",
							preset: preset.id,
							binary: missing,
							installHint: preset.installHint,
							detail: `${missing} was not found (install with \`${preset.installHint}\`)`,
						};
					}
					const argv = presetArgv(preset.id, binaryPath);
					if (argv === null) {
						return {
							status: "refused",
							reason: `no dispatched run has written a display feed under ${stateDir()}/runs yet; the logs pane follows the newest run once one starts`,
						};
					}
					const pendingId = beginPendingOpen(effectiveName);
					try {
						const ref = await openUtility({
							argv,
							cwd,
							label: preset.id,
							name: effectiveName,
							title: effectiveName,
							kind: "view",
							...(request.where !== undefined ? { where: request.where } : {}),
							...(resolvedTab !== undefined ? { tab: resolvedTab } : {}),
							...(appliedShare !== undefined ? { share: appliedShare } : {}),
						});
						if (ref === null) return { status: "unavailable", reason: `pane host refused to open ${effectiveName}` };
						if ("refused" in ref) return { status: "refused", reason: ref.refused };
						return {
							status: "opened",
							label: preset.id,
							...(validatedName !== undefined ? { name: effectiveName } : {}),
							...(resolvedTab !== undefined ? { tab: resolvedTab } : {}),
							...(request.where !== undefined ? { where: request.where } : {}),
							...openedPlacement(ref),
						};
					} finally {
						pendingOpens.delete(pendingId);
					}
				}
				if (!deps.mux.available()) return { status: "unavailable", reason: unavailableReason(deps.mux) };
				const argv = request.argv ?? [];
				if (argv.length === 0) return { status: "refused", reason: "nothing to run" };
				const label = validatedName ?? argv[0] ?? "pane";
				const collision = await checkOpenNames(deps.mux, label, resolvedTab);
				if (collision !== null) return { status: "refused", reason: collision };
				const pendingId = beginPendingOpen(label);
				try {
					const ref = await openUtility({
						argv,
						cwd,
						label,
						...(validatedName !== undefined ? { name: validatedName, title: validatedName } : {}),
						...(request.where !== undefined ? { where: request.where } : {}),
						...(resolvedTab !== undefined ? { tab: resolvedTab } : {}),
						...(appliedShare !== undefined ? { share: appliedShare } : {}),
					});
					if (ref === null) return { status: "unavailable", reason: `pane host refused to open ${label}` };
					if ("refused" in ref) return { status: "refused", reason: ref.refused };
					return { status: "opened", label, name: label, ...openedPlacement(ref) };
				} finally {
					pendingOpens.delete(pendingId);
				}
			});
		},

		peers: peerOps.peers,
		handoff: peerOps.handoff,

		read: peerOps.read,
		send: peerOps.send,
		wait: peerOps.wait,

		attachYazi(controller: PanesYaziController): () => void {
			yaziController = controller;
			return () => {
				if (yaziController === controller) yaziController = null;
			};
		},

		attachWatch(controller: PanesWatchController): () => void {
			watchController = controller;
			return () => {
				if (watchController === controller) watchController = null;
			};
		},

		async board(action): Promise<PanesBoardResult> {
			if (!deps.mux.available()) return { status: "unavailable", reason: unavailableReason(deps.mux) };
			if (boardController === null)
				return { status: "unavailable", reason: "the board dock is not wired in this session" };
			if (action === "toggle") return boardController.toggle();
			if (action === "hide") {
				return (await boardController.hide())
					? { status: "hidden" }
					: { status: "unavailable", reason: "the board dock is not open" };
			}
			if (action === "close") {
				return (await boardController.close())
					? { status: "closed" }
					: { status: "unavailable", reason: "the board dock is not open" };
			}
			return boardController.show(action.view);
		},

		attachBoard(controller: PanesBoardController): () => void {
			boardController = controller;
			return () => {
				if (boardController === controller) boardController = null;
			};
		},
	};
}
