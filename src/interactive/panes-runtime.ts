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
 */

import type { PancodeSettings } from "../core/config.js";
import type { MainSandboxPolicy } from "../core/sandbox/main-session.js";
import { pancodeStateDir, resolvePancodeDirs } from "../core/xdg.js";
import type { DispatchSnapshot } from "../domains/dispatch/contract.js";
import { newestRunFeedRunId } from "../domains/dispatch/run-feed.js";
import { clampPaneShare, DOCK_SLOTS } from "../domains/panes/dock-controller.js";
import {
	type MuxContract,
	type MuxOpenedPaneRef,
	type MuxOpenUtilityPaneRequest,
	type MuxPaneRecord,
	PANE_PLACEMENTS,
} from "../domains/panes/index.js";
import {
	PANES_PRESETS,
	PANES_VIEWS,
	type PanesDockReport,
	type PanesInventoryEntry,
	type PanesOpenResult,
	type PanesOperations,
	type PanesStatus,
	resolvePanesPresetId,
} from "../domains/panes/operations.js";
import { logsViewerCommand } from "../domains/panes/viewer-command.js";
import { resolveBinary } from "../tools/executables.js";
import { createCommandPaneOp } from "./panes-runtime/command-pane.js";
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
	/** Resolve the main-session OS sandbox policy for a detached command pane, or refuse when unavailable. */
	resolveCommandSandboxPolicy?: (
		cwd: string,
		options?: { readOnly?: boolean },
	) => MainSandboxPolicy | { refused: string };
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

/** Strip mux-internal tab/workspace ids so an opened pane ref spreads straight into `PanesOpenResult`. */
const openedPlacement = ({ tabId: _tabId, workspaceId: _workspaceId, ...opened }: MuxOpenedPaneRef) => opened;

export function createPanesRuntime(deps: PanesRuntimeDeps): PanesOperations {
	const probe = deps.resolveBinaryPath ?? resolveBinary;
	const stateDir = deps.stateDir ?? pancodeStateDir;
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

	const commandPane = createCommandPaneOp({
		mux: deps.mux,
		getSettings: deps.getSettings,
		getCwd: deps.getCwd,
		...(deps.resolveCommandSandboxPolicy ? { resolveCommandSandboxPolicy: deps.resolveCommandSandboxPolicy } : {}),
		stateDir,
		unavailableReason: () => unavailableReason(deps.mux),
		beginPendingOpen,
		endPendingOpen: (id) => {
			pendingOpens.delete(id);
		},
		openUtility,
	});

	const peerOps = createPanesPeerOperations({
		mux: deps.mux,
		getSettings: deps.getSettings,
		getCwd: deps.getCwd,
		...(deps.agentRefusal ? { agentRefusal: deps.agentRefusal } : {}),
		probe,
		unavailableReason: () => unavailableReason(deps.mux),
		matchOwnedPane: matchFuzzyPeerPane,
		serializeNamespace,
		beginPendingOpen,
		endPendingOpen: (id) => {
			pendingOpens.delete(id);
		},
		openUtility,
		getExitedCommandSummary: commandPane.getExitedSummary,
		commandLaunchOf: commandPane.launchOf,
		getLaunchExitSummary: commandPane.getLaunchExitSummary,
	});

	const docks = async (): Promise<ReadonlyArray<PanesDockReport>> => {
		const reports: PanesDockReport[] = [];
		for (const slot of DOCK_SLOTS) {
			const state = deps.mux.dockVisibility(slot);
			reports.push({ slot, state });
		}
		return reports;
	};

	const layoutOps = createPanesLayoutOperations({
		mux: deps.mux,
		unavailableReason: () => unavailableReason(deps.mux),
		docks,
		serializeNamespace,
		getExitedCommandSummary: commandPane.getExitedSummary,
		pruneExitedSummaries: commandPane.pruneExitedSummaries,
	});

	return {
		...layoutOps,

		docks,

		status(): PanesStatus {
			const detection = deps.mux.detection();
			const settings = deps.getSettings();
			return {
				available: deps.mux.available(),
				reason: detection.reason,
				settings: {
					journal: settings.fleet.history.journal,
				},
				docks: deps.mux.docks().map((dock) => ({
					slot: dock.slot,
					paneId: dock.paneId,
					targetShare: dock.targetShare,
					hidden: dock.hidden,
				})),
				panes: [...inventory(deps.mux.list()), ...pendingOpens.values()],
			};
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
					return await commandPane.openCommandPane(
						{ ...request, command: request.command },
						{
							cwd,
							...(validatedName !== undefined ? { name: validatedName } : {}),
							...(request.where !== undefined ? { where: request.where } : {}),
							...(resolvedTab !== undefined ? { tab: resolvedTab } : {}),
							...(appliedShare !== undefined ? { share: appliedShare } : {}),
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
	};
}
