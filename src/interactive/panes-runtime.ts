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

import type { PancodeSettings } from "../core/config.js";
import { pancodeStateDir, resolvePancodeDirs } from "../core/xdg.js";
import type { DispatchSnapshot } from "../domains/dispatch/contract.js";
import { newestRunFeedRunId } from "../domains/dispatch/run-feed.js";
import { DOCK_SLOTS } from "../domains/panes/dock-controller.js";
import type { MuxContract, MuxOpenUtilityPaneRequest, MuxPaneRecord, MuxPaneRef } from "../domains/panes/index.js";
import {
	PANE_PLACEMENTS,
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
import { logsViewerCommand } from "../domains/panes/viewer-command.js";
import { resolveBinary } from "../tools/executables.js";
import { type PaneWatchSource, paneWatchDecision } from "./pane-policy.js";
import {
	createPanesLayoutOperations,
	matchNamedPane,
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
	): Promise<MuxPaneRef | { refused: string } | null> => {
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
	): Promise<Exclude<PanesFilesResult, { status: "closed" } | { status: "hidden" }>> => {
		const preset = PANES_PRESETS[0];
		if (!deps.getSettings().interface.panes.files.enabled) {
			return { status: "refused", reason: "the files pane is disabled by interface.panes.files.enabled" };
		}
		if (!yaziController) {
			return { status: "unavailable", reason: "the files pane return path is not ready" };
		}
		const pendingId = beginPendingOpen(preset.id);
		try {
			const result = await yaziController.open(once ? { once: true } : undefined);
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

	const peerOps = createPanesPeerOperations({
		mux: deps.mux,
		getSettings: deps.getSettings,
		getCwd: deps.getCwd,
		...(deps.agentRefusal ? { agentRefusal: deps.agentRefusal } : {}),
		probe,
		unavailableReason: () => unavailableReason(deps.mux),
		matchOwnedPane: matchNamedPane,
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

		async open(request): Promise<PanesOpenResult> {
			const cwdResolved = resolvePaneCwd(request.cwd, deps.getCwd());
			if (!cwdResolved.ok) return { status: "refused", reason: cwdResolved.reason };
			const cwd = cwdResolved.cwd;
			if (request.where !== undefined && !(PANE_PLACEMENTS as ReadonlyArray<string>).includes(request.where)) {
				return { status: "refused", reason: `where must be one of ${PANE_PLACEMENTS.join(", ")}` };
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
			if (
				request.share !== undefined &&
				(!Number.isFinite(request.share) || request.share <= 0.05 || request.share >= 0.95)
			) {
				return { status: "refused", reason: "share must be a number between 0.05 and 0.95" };
			}
			let validatedName: string | undefined;
			if (request.name !== undefined) {
				const checked = validatePaneName(request.name);
				if (!checked.ok) return { status: "refused", reason: checked.reason };
				validatedName = checked.name;
			}
			const requestedView = request.view ?? request.preset;
			if (requestedView !== undefined) {
				if (requestedView === "workers") {
					if (!deps.mux.available()) return { status: "unavailable", reason: unavailableReason(deps.mux) };
					if (watchController === null) {
						return { status: "unavailable", reason: "the workers pane is not wired in this session" };
					}
					const opened = await watchController.ensureOpen();
					return opened
						? { status: "opened", label: "workers", name: "workers", paneId: null }
						: { status: "unavailable", reason: "could not open the workers pane" };
				}
				if (requestedView === "board") {
					if (!deps.mux.available()) return { status: "unavailable", reason: unavailableReason(deps.mux) };
					if (boardController === null) {
						return { status: "unavailable", reason: "the board dock is not wired in this session" };
					}
					const opened = await boardController.ensureOpen();
					return opened
						? { status: "opened", label: "board", name: "board", paneId: null }
						: { status: "unavailable", reason: "could not open the board pane" };
				}
				const presetId = resolvePanesPresetId(requestedView);
				const preset = presetId === null ? undefined : PANES_PRESETS.find((entry) => entry.id === presetId);
				if (!preset) {
					return { status: "refused", reason: `unknown view: ${requestedView} (use one of ${PANES_VIEWS.join(", ")})` };
				}
				if (preset.id === "files") {
					const result = await openFiles(request.once === true);
					if (result.status === "opened") {
						return {
							status: "opened",
							label: preset.id,
							...(validatedName !== undefined ? { name: validatedName } : {}),
							paneId: result.paneId,
							existing: result.existing,
							...(result.revealed ? { revealed: true } : {}),
						};
					}
					if (result.status === "missing-binary") {
						return { ...result, preset: preset.id };
					}
					return result;
				}
				if (!deps.mux.available()) return { status: "unavailable", reason: unavailableReason(deps.mux) };
				const effectiveName = validatedName ?? preset.id;
				if (validatedName !== undefined) {
					const clash = deps.mux
						.list()
						.find((record) => paneDisplayName(record).toLowerCase() === validatedName.toLowerCase());
					if (clash) {
						return { status: "refused", reason: `a pane named '${validatedName}' is already open` };
					}
				} else if (request.where === undefined) {
					// One pane per unnamed preset. A second `/panes open shell` focuses the live one.
					const live = deps.mux.list().find((record) => record.purpose === "utility" && record.label === preset.id);
					if (live) {
						await deps.mux.unzoomSelf();
						await deps.mux.focusPane(live.ref.paneId);
						return {
							status: "opened",
							label: preset.id,
							paneId: live.ref.paneId,
							existing: true,
						};
					}
				}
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
						...(request.share !== undefined ? { share: request.share } : {}),
					});
					if (ref === null) return { status: "unavailable", reason: `pane host refused to open ${effectiveName}` };
					if ("refused" in ref) return { status: "refused", reason: ref.refused };
					return {
						status: "opened",
						label: preset.id,
						...(validatedName !== undefined ? { name: effectiveName } : {}),
						...(resolvedTab !== undefined ? { tab: resolvedTab } : {}),
						...(request.where !== undefined ? { where: request.where } : {}),
						paneId: ref.paneId,
					};
				} finally {
					pendingOpens.delete(pendingId);
				}
			}
			if (!deps.mux.available()) return { status: "unavailable", reason: unavailableReason(deps.mux) };
			const argv = request.argv ?? [];
			if (argv.length === 0) return { status: "refused", reason: "nothing to run" };
			const label = validatedName ?? argv[0] ?? "pane";
			const pendingId = beginPendingOpen(label);
			try {
				const ref = await openUtility({
					argv,
					cwd,
					label,
					...(validatedName !== undefined ? { name: validatedName, title: validatedName } : {}),
					...(request.where !== undefined ? { where: request.where } : {}),
					...(resolvedTab !== undefined ? { tab: resolvedTab } : {}),
					...(request.share !== undefined ? { share: request.share } : {}),
				});
				if (ref === null) return { status: "unavailable", reason: `pane host refused to open ${label}` };
				if ("refused" in ref) return { status: "refused", reason: ref.refused };
				return { status: "opened", label, name: label, paneId: ref.paneId };
			} finally {
				pendingOpens.delete(pendingId);
			}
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
