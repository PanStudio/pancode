// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import {
	clampPaneShare,
	fitAnchorRightShare,
	fitDockColumnStackShare,
	planUtilityPlacement,
} from "../dock-controller.js";
import { paneRecord } from "../pane-registry.js";
import type { MuxClient } from "../socket-client.js";
import {
	findOwnedTabByName,
	type MuxOpenedPaneRef,
	type MuxOwnedTab,
	type MuxPaneRef,
	NO_ANCHOR_BACKGROUND_REFUSAL,
} from "../types.js";
import { win32PaneLaunch } from "../workspace/platform-win32.js";
import {
	failureFrom,
	METADATA_SOURCE,
	type MuxOpenUtilityPaneRequest,
	type MuxRuntimeContext,
	OWNER_TOKEN_KEY,
	OWNER_TOKEN_VALUE,
	pruneOwnedTabs,
	reporter,
	TOKEN_VALUE_MAX,
} from "./context.js";

/**
 * Single-quoting that reads the same under POSIX shells and fish: `'` and `\`
 * are escaped outside the quotes, since fish treats `\` as an escape inside them.
 */
function shellQuote(argv: ReadonlyArray<string>): string {
	return argv.map((arg) => `'${arg.replace(/['\\]/gu, (char) => `'\\${char}'`)}'`).join(" ");
}

/** The pane variable carrying `textArg`; it must not end in PATH, which fish splits on colons. */
const PANE_TEXT_ARG = "PANCODE_PANE_ARG";

/**
 * Text typed into a pane shell goes through its line editor first, which acts
 * on control characters (Ctrl+U erases the line, a newline submits it) before
 * any quoting applies.
 */
function refuseControlBytes(values: ReadonlyArray<string>): void {
	for (const value of values) {
		if ([...value].some((char) => char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f)) {
			throw new Error(`pane argument contains a control character: ${JSON.stringify(value)}`);
		}
	}
}

function token(value: string | undefined | null): string | null {
	if (typeof value !== "string" || value.length === 0) return null;
	return value.length > TOKEN_VALUE_MAX ? value.slice(0, TOKEN_VALUE_MAX) : value;
}

/** A dock request's optional share and row floor, passed on only when set. */
function dockSizing(dock: NonNullable<MuxOpenUtilityPaneRequest["dock"]>): { share?: number; minCells?: number } {
	return {
		...(dock.share === undefined ? {} : { share: dock.share }),
		...(dock.minCells === undefined ? {} : { minCells: dock.minCells }),
	};
}

async function tagOwner(
	live: MuxClient,
	paneId: string,
	tokens: Readonly<Record<string, string | null>>,
	title?: string,
): Promise<void> {
	await live.paneReportMetadata({
		paneId,
		source: METADATA_SOURCE,
		...(title === undefined ? {} : { title }),
		tokens: {
			[OWNER_TOKEN_KEY]: OWNER_TOKEN_VALUE,
			...tokens,
		},
	});
}

/** Reconcile owned tabs against the live workspace tab list and find one by name. */
async function findLiveOwnedTab(
	live: MuxClient,
	ownedTabs: Map<string, MuxOwnedTab>,
	workspaceId: string | undefined,
	name: string,
): Promise<MuxOwnedTab | null> {
	pruneOwnedTabs(ownedTabs, await live.tabList(workspaceId));
	return findOwnedTabByName(ownedTabs.values(), name);
}

function splitRatioFor(share: number | undefined): number | undefined {
	if (share === undefined || !Number.isFinite(share) || share <= 0) return undefined;
	return 1 - clampPaneShare(share);
}

export async function openUtilityPaneImpl(
	ctx: MuxRuntimeContext,
	request: MuxOpenUtilityPaneRequest,
): Promise<MuxOpenedPaneRef | null> {
	const { log, now, registry, anchorPaneId, docks, ownedTabs, exitedPanes, failedUtilityPanes, attempt, detection } =
		ctx;
	const report = reporter(request.onFailure);
	// Idempotence for docks: a slot that already has a pane answers with it.
	const dockSlot = request.dock?.slot;
	if (dockSlot && docks) {
		const existing = docks.stateFor(dockSlot);
		const held = existing ? registry.byPaneId(existing.paneId) : null;
		if (held) return held.ref;
	}
	return await attempt(
		"openUtilityPane",
		async (live) => {
			for (const paneId of failedUtilityPanes) {
				await live.paneClose(paneId);
				failedUtilityPanes.delete(paneId);
			}
			// herdr's pane shell on Windows is PowerShell, which has no `exec`;
			// the command rides in the new pane's environment instead.
			const win32Launch =
				process.platform === "win32"
					? win32PaneLaunch(
							request.textArg === undefined ? request.argv : [...request.argv, request.textArg],
							request.stdoutPath,
						)
					: null;
			if (!win32Launch) refuseControlBytes([...request.argv, ...(request.stdoutPath ? [request.stdoutPath] : [])]);
			const textEnv = !win32Launch && request.textArg !== undefined ? { [PANE_TEXT_ARG]: request.textArg } : null;
			const env = win32Launch
				? { ...request.env, ...win32Launch.env }
				: textEnv
					? { ...request.env, ...textEnv }
					: request.env;
			const ratio = splitRatioFor(request.share);
			const refusePlacement = (reason: string): null => {
				log("info", `mux ${request.label} pane refused: ${reason}`);
				report({ message: reason });
				try {
					request.onRefused?.(reason);
				} catch {
					// The refusal is the answer; a throwing listener does not turn it into a failure.
				}
				return null;
			};
			const splitRequest = (splitDirection: "right" | "down", targetPaneId: string, splitRatio: number | undefined) => ({
				direction: splitDirection,
				targetPaneId,
				cwd: request.cwd,
				focus: false,
				...(splitRatio !== undefined ? { ratio: splitRatio } : {}),
				...(env ? { env } : {}),
			});
			const toPaneRef = (pane: { paneId: string; tabId: string; workspaceId: string }): MuxPaneRef => ({
				paneId: pane.paneId,
				tabId: pane.tabId,
				workspaceId: pane.workspaceId,
			});
			let ref: MuxPaneRef;
			let placement: Omit<MuxOpenedPaneRef, keyof MuxPaneRef> =
				request.share !== undefined ? { share: clampPaneShare(request.share) } : {};
			/**
			 * Plan a horizontal split against `targetPaneId` while preserving the 60-column floor on every split
			 * (anchor tab and named tabs alike). Only anchor splits may stack vertically under an open dock column.
			 */
			const planRightSplit = async (
				targetPaneId: string,
				isAnchor: boolean,
			): Promise<
				| {
						direction: "right" | "down";
						targetPaneId: string;
						ratio: number | undefined;
						placement: Omit<MuxOpenedPaneRef, keyof MuxPaneRef>;
				  }
				| { refused: string }
			> => {
				const geometry = await live.paneLayout(targetPaneId);
				const targetRect = geometry.panes.find((pane) => pane.paneId === targetPaneId)?.rect;
				if (!targetRect) {
					return { direction: "right", targetPaneId, ratio, placement };
				}
				const subject = isAnchor ? "PanCode" : "the target pane";
				const dockCol = isAnchor ? (docks?.columnPaneId(geometry) ?? null) : null;
				if (request.share !== undefined) {
					const fitted = fitAnchorRightShare(targetRect.width, request.share);
					if (fitted.ok) {
						return {
							direction: "right",
							targetPaneId,
							ratio: 1 - fitted.share,
							placement: {
								share: fitted.share,
								...(fitted.capped ? { shareCapped: true, shareCapReason: "anchor-floor" as const } : {}),
							},
						};
					}
					if (dockCol !== null) {
						const stacked = fitDockColumnStackShare(request.share);
						return {
							direction: "down",
							targetPaneId: dockCol,
							ratio: 1 - stacked.share,
							placement: {
								share: stacked.share,
								stacked: true,
								...(stacked.capped ? { shareCapped: true, shareCapReason: "dock-column" as const } : {}),
							},
						};
					}
					return {
						refused: `${request.label} needs ${fitted.needed} more columns: opening it would leave ${subject} ${fitted.kept} columns, and it keeps at least 60.`,
					};
				}
				if (isAnchor) {
					const placed = planUtilityPlacement({ paneId: targetPaneId, width: targetRect.width }, dockCol, request.label);
					if ("refused" in placed) return placed;
					return {
						direction: placed.direction,
						targetPaneId: placed.targetPaneId,
						ratio,
						placement: placed.direction === "down" ? { stacked: true } : {},
					};
				}
				const kept = Math.floor(targetRect.width / 2);
				if (kept < 60) {
					return {
						refused: `${request.label} needs ${60 - kept} more columns: opening it would leave ${subject} ${kept} columns, and it keeps at least 60.`,
					};
				}
				return { direction: "right", targetPaneId, ratio, placement: {} };
			};
			if (request.dock && docks) {
				const placed = await docks.open(request.dock.slot, {
					onRefused: (message) => report({ message }),
					...dockSizing(request.dock),
					...(request.dock.hidden ? { hidden: true } : {}),
					cwd: request.cwd,
					...(env ? { env } : {}),
				});
				// A refusal (anchor too small) is an answer, not a failure.
				if (placed === null) return null;
				ref = placed;
			} else if (request.where === "background" || request.dock?.hidden) {
				if (!docks) {
					return refusePlacement(NO_ANCHOR_BACKGROUND_REFUSAL);
				}
				ref = await docks.openBackground({
					cwd: request.cwd,
					...(env ? { env } : {}),
					...(request.share !== undefined ? { share: request.share } : {}),
					...(request.tab !== undefined ? { homeTabName: request.tab } : {}),
					...(request.purpose === "files" ? { managedFiles: true } : {}),
				});
			} else if (request.where === "tab") {
				const tabName = request.tab ?? request.name ?? request.label;
				const workspaceId = detection.self.workspaceId ?? (await live.paneCurrent()).workspaceId;
				const existingTab = await findLiveOwnedTab(live, ownedTabs, workspaceId, tabName);
				if (existingTab?.managedFiles === true && request.purpose !== "files") {
					return refusePlacement(`tab '${existingTab.name}' is reserved for the dedicated files view`);
				}
				let openedInExisting: MuxPaneRef | null = null;
				if (existingTab && request.purpose !== "files") {
					const panes = await live.paneList(workspaceId);
					const tabPanes = panes.filter((pane) => pane.tabId === existingTab.tabId);
					const targetPane = tabPanes.filter((pane) => registry.owns(pane.paneId)).at(-1);
					if (targetPane) {
						const planned = await planRightSplit(targetPane.paneId, false);
						if ("refused" in planned) return refusePlacement(planned.refused);
						placement = planned.placement;
						openedInExisting = toPaneRef(
							await live.paneSplit(splitRequest(planned.direction, planned.targetPaneId, planned.ratio)),
						);
					} else if (tabPanes.length > 0) {
						return refusePlacement(`tab '${tabName}' contains only panes PanCode did not open`);
					}
				}
				if (openedInExisting !== null) {
					ref = openedInExisting;
				} else {
					const created = await live.tabCreate({
						workspaceId,
						cwd: request.cwd,
						label: tabName,
						focus: false,
						...(env ? { env } : {}),
					});
					ownedTabs.set(created.tab.tabId, {
						tabId: created.tab.tabId,
						workspaceId,
						name: tabName,
						...(request.purpose === "files" ? { managedFiles: true } : {}),
					});
					// A brand-new tab is unsplit, so no split share was applied.
					placement = {};
					ref = { paneId: created.rootPane.paneId, tabId: created.rootPane.tabId, workspaceId };
				}
			} else {
				const direction: "right" | "down" =
					request.where === "below" ? "down" : request.where === "beside" ? "right" : (request.direction ?? "right");
				if (request.tab !== undefined) {
					const workspaceId = detection.self.workspaceId ?? (await live.paneCurrent()).workspaceId;
					const existingTab = await findLiveOwnedTab(live, ownedTabs, workspaceId, request.tab);
					if (!existingTab) return refusePlacement(`no tab named '${request.tab}'`);
					if (existingTab.managedFiles === true && request.purpose !== "files") {
						return refusePlacement(`tab '${existingTab.name}' is reserved for the dedicated files view`);
					}
					const panes = await live.paneList(workspaceId);
					const ownedTabPanes = panes.filter((pane) => pane.tabId === existingTab.tabId && registry.owns(pane.paneId));
					const targetPane = ownedTabPanes.at(-1);
					if (!targetPane) {
						return refusePlacement(`tab '${request.tab}' has no PanCode-owned pane to split`);
					}
					if (direction === "right") {
						const planned = await planRightSplit(targetPane.paneId, false);
						if ("refused" in planned) return refusePlacement(planned.refused);
						placement = planned.placement;
						ref = toPaneRef(await live.paneSplit(splitRequest(planned.direction, planned.targetPaneId, planned.ratio)));
					} else {
						ref = toPaneRef(await live.paneSplit(splitRequest(direction, targetPane.paneId, ratio)));
					}
				} else {
					const anchor = anchorPaneId ?? (await live.paneCurrent()).paneId;
					if (direction === "right") {
						const planned = await planRightSplit(anchor, true);
						if ("refused" in planned) return refusePlacement(planned.refused);
						placement = planned.placement;
						ref = toPaneRef(await live.paneSplit(splitRequest(planned.direction, planned.targetPaneId, planned.ratio)));
					} else {
						ref = toPaneRef(await live.paneSplit(splitRequest(direction, anchor, ratio)));
					}
				}
			}
			const purpose = request.purpose ?? "utility";
			const paneName = request.name ?? request.label;
			exitedPanes.delete(paneName.toLowerCase());
			registry.record(
				paneRecord(ref, {
					purpose,
					name: paneName,
					...(request.kind !== undefined ? { kind: request.kind } : {}),
					label: request.label,
					openedAt: now(),
					...(request.dockKey === undefined ? {} : { dockKey: request.dockKey }),
				}),
			);
			try {
				const title = request.title;
				if (title !== undefined) {
					try {
						await live.paneRename(ref.paneId, title);
					} catch {
						// Presentation is optional; a rename failure must not strand an otherwise healthy pane.
					}
				}
				// The `role` token identifies adopted docks and the managed files tab.
				// Owner `pid` is tagged only on docks and the managed files tab so
				// crash-recovery orphan reaping never touches unrelated parked terminals.
				const tagOwnerPid = request.dock !== undefined || purpose === "files";
				await tagOwner(
					live,
					ref.paneId,
					{
						role: token(purpose),
						...(tagOwnerPid ? { pid: token(String(process.pid)) } : {}),
						...(request.dockKey === undefined ? {} : { dock_key: token(request.dockKey) }),
						...(request.dock ? { dock: token(request.dock.slot) } : {}),
					},
					title,
				);
				if (win32Launch) {
					// PowerShell submits a line on carriage return; a line feed only
					// opens a continuation prompt.
					await live.paneSendText(ref.paneId, `${win32Launch.line}\r`);
				} else if (request.argv.length > 0) {
					// herdr has no argv parameter on pane.split, so the command goes in
					// through the pane's shell. `exec` replaces the shell so the pane
					// exits with the program and emits pane.exited for reconciliation.
					// The leading space keeps the line out of the operator's shell history
					// under fish, and under bash and zsh with ignorespace.
					const redirect = request.stdoutPath ? ` > ${shellQuote([request.stdoutPath])}` : "";
					// `"$VAR"` expands to one word, unparsed, in POSIX shells and fish alike.
					const text = textEnv ? ` "$${PANE_TEXT_ARG}"` : "";
					await live.paneSendText(ref.paneId, ` exec ${shellQuote(request.argv)}${text}${redirect}\n`);
				}
				return { ...ref, ...placement };
			} catch (error) {
				try {
					await live.paneClose(ref.paneId);
				} catch (cleanupError) {
					// Retry rollback on the next open or shutdown, never publish a failed pane as ready.
					failedUtilityPanes.add(ref.paneId);
					log("debug", `mux utility rollback failed: ${String(cleanupError)}`);
				}
				registry.forget(ref.paneId);
				docks?.notePaneGone(ref.paneId);
				throw error;
			}
		},
		null,
		(error) => report(failureFrom(error)),
	);
}
