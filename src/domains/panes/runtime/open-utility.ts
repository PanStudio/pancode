// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import {
	clampPaneShare,
	fitAnchorRightShare,
	fitDockColumnStackShare,
	PARKING_TAB_LABEL,
	planUtilityPlacement,
} from "../dock-controller.js";
import { paneRecord } from "../pane-registry.js";
import type { MuxClient } from "../socket-client.js";
import { findOwnedTabByName, MuxError, type MuxOwnedTab, type MuxPaneRef } from "../types.js";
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
): Promise<MuxPaneRef | null> {
	const {
		log,
		now,
		registry,
		anchorPaneId,
		docks,
		anchorlessParked,
		ownedTabs,
		exitedPanes,
		failedUtilityPanes,
		attempt,
		detection,
	} = ctx;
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
			let ref: MuxPaneRef;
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
			} else if (request.where === "background") {
				if (docks) {
					ref = await docks.openBackground({
						cwd: request.cwd,
						...(env ? { env } : {}),
						...(request.share !== undefined ? { share: request.share } : {}),
					});
				} else {
					const existingParkedId = anchorlessParked.keys().next().value;
					let spawned: MuxPaneRef | null = null;
					if (existingParkedId !== undefined) {
						try {
							const pane = await live.paneSplit({
								direction: "down",
								targetPaneId: existingParkedId,
								cwd: request.cwd,
								focus: false,
								...(env ? { env } : {}),
							});
							spawned = { paneId: pane.paneId, tabId: pane.tabId, workspaceId: pane.workspaceId };
						} catch (error) {
							if (!(error instanceof MuxError && error.kind === "not_found")) throw error;
							anchorlessParked.delete(existingParkedId);
						}
					}
					if (spawned === null) {
						const created = await live.tabCreate({
							...(detection.self.workspaceId ? { workspaceId: detection.self.workspaceId } : {}),
							cwd: request.cwd,
							label: PARKING_TAB_LABEL,
							focus: false,
							...(env ? { env } : {}),
						});
						spawned = {
							paneId: created.rootPane.paneId,
							tabId: created.rootPane.tabId,
							workspaceId: created.rootPane.workspaceId,
						};
					}
					ref = spawned;
					anchorlessParked.set(ref.paneId, {
						tabId: ref.tabId,
						share: clampPaneShare(request.share ?? 0.5),
					});
				}
			} else if (request.where === "tab") {
				const tabName = request.tab ?? request.name ?? request.label;
				const workspaceId = detection.self.workspaceId ?? (await live.paneCurrent()).workspaceId;
				const existingTab = await findLiveOwnedTab(live, ownedTabs, workspaceId, tabName);
				let openedInExisting: MuxPaneRef | null = null;
				if (existingTab) {
					const panes = await live.paneList(workspaceId);
					const tabPanes = panes.filter((pane) => pane.tabId === existingTab.tabId);
					const targetPane = tabPanes.filter((pane) => registry.owns(pane.paneId)).at(-1);
					if (targetPane) {
						const pane = await live.paneSplit({
							direction: "right",
							targetPaneId: targetPane.paneId,
							cwd: request.cwd,
							focus: false,
							...(ratio !== undefined ? { ratio } : {}),
							...(env ? { env } : {}),
						});
						openedInExisting = { paneId: pane.paneId, tabId: pane.tabId, workspaceId: pane.workspaceId };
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
					ownedTabs.set(created.tab.tabId, { tabId: created.tab.tabId, workspaceId, name: tabName });
					ref = { paneId: created.rootPane.paneId, tabId: created.rootPane.tabId, workspaceId };
				}
			} else {
				const direction: "right" | "down" =
					request.where === "below" ? "down" : request.where === "beside" ? "right" : (request.direction ?? "right");
				if (request.tab !== undefined) {
					const workspaceId = detection.self.workspaceId ?? (await live.paneCurrent()).workspaceId;
					const existingTab = await findLiveOwnedTab(live, ownedTabs, workspaceId, request.tab);
					if (!existingTab) return refusePlacement(`no tab named '${request.tab}'`);
					const panes = await live.paneList(workspaceId);
					const ownedTabPanes = panes.filter((pane) => pane.tabId === existingTab.tabId && registry.owns(pane.paneId));
					const targetPane = ownedTabPanes.at(-1);
					if (!targetPane) {
						return refusePlacement(`tab '${request.tab}' has no PanCode-owned pane to split`);
					}
					const pane = await live.paneSplit({
						direction,
						targetPaneId: targetPane.paneId,
						cwd: request.cwd,
						focus: false,
						...(ratio !== undefined ? { ratio } : {}),
						...(env ? { env } : {}),
					});
					ref = { paneId: pane.paneId, tabId: pane.tabId, workspaceId: pane.workspaceId };
				} else {
					const anchor = anchorPaneId ?? (await live.paneCurrent()).paneId;
					let split: { direction: "right" | "down"; targetPaneId: string } = {
						direction,
						targetPaneId: anchor,
					};
					let splitRatio = ratio;
					if (split.direction === "right") {
						// Protect PanCode's 60-column floor whether or not an explicit share was requested.
						const geometry = await live.paneLayout(anchor);
						const anchorRect = geometry.panes.find((pane) => pane.paneId === anchor)?.rect;
						if (anchorRect) {
							if (request.share !== undefined) {
								const fitted = fitAnchorRightShare(anchorRect.width, request.share);
								if (fitted.ok) {
									splitRatio = 1 - fitted.share;
									request.onShareApplied?.({
										share: fitted.share,
										capped: fitted.capped,
										...(fitted.capped ? { capReason: "anchor-floor" } : {}),
									});
								} else {
									const dockCol = docks?.columnPaneId(geometry) ?? null;
									if (dockCol !== null) {
										const stacked = fitDockColumnStackShare(request.share);
										split = { direction: "down", targetPaneId: dockCol };
										splitRatio = 1 - stacked.share;
										request.onShareApplied?.({
											share: stacked.share,
											capped: stacked.capped,
											...(stacked.capped ? { capReason: "dock-column" } : {}),
										});
									} else {
										return refusePlacement(
											`${request.label} needs ${fitted.needed} more columns: opening it would leave PanCode ${fitted.kept} columns, and it keeps at least 60.`,
										);
									}
								}
							} else {
								const placed = planUtilityPlacement(
									{ paneId: anchor, width: anchorRect.width },
									docks?.columnPaneId(geometry) ?? null,
									request.label,
								);
								if ("refused" in placed) return refusePlacement(placed.refused);
								split = placed;
							}
						}
					}
					const pane = await live.paneSplit({
						direction: split.direction,
						targetPaneId: split.targetPaneId,
						cwd: request.cwd,
						focus: false,
						...(splitRatio !== undefined ? { ratio: splitRatio } : {}),
						...(env ? { env } : {}),
					});
					ref = { paneId: pane.paneId, tabId: pane.tabId, workspaceId: pane.workspaceId };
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
				// The `role` token is what adoptPane finds again after a restart.
				await tagOwner(
					live,
					ref.paneId,
					{
						role: token(purpose),
						...(request.dockKey === undefined ? {} : { dock_key: token(request.dockKey) }),
						// The pid lets a later session tell a parked orphan from a live session's dock.
						...(request.dock ? { dock: token(request.dock.slot), pid: token(String(process.pid)) } : {}),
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
				return ref;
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
