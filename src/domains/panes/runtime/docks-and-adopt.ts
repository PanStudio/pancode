// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { processAlive } from "../../../core/process-identity.js";
import { type DockSlot, type DockState, PARKING_TAB_LABEL } from "../dock-controller.js";
import { paneRecord } from "../pane-registry.js";
import type { MuxPanePurpose, MuxPaneRef } from "../types.js";
import {
	failureFrom,
	hasOwnedPaneToken,
	type MuxPaneOpenFailure,
	type MuxRuntimeContext,
	reporter,
} from "./context.js";

interface MuxDockAndAdoptOps {
	adoptPane(request: { purpose: MuxPanePurpose; label: string; dock?: DockSlot }): Promise<MuxPaneRef | null>;
	docks(): ReadonlyArray<DockState>;
	dockVisibility(slot: DockSlot): "visible" | "hidden" | "closed";
	hideDock(slot: DockSlot, options?: { onFailure?: (failure: MuxPaneOpenFailure) => void }): Promise<boolean>;
	showDock(slot: DockSlot, options?: { onFailure?: (failure: MuxPaneOpenFailure) => void }): Promise<MuxPaneRef | null>;
	closeDock(slot: DockSlot): Promise<boolean>;
	reapParkedOrphans(): Promise<number>;
}

export function createDockAndAdoptOps(
	ctx: MuxRuntimeContext,
	closePane: (paneId: string) => Promise<boolean>,
): MuxDockAndAdoptOps {
	const { detection, log, now, registry, docks, attempt, followMove } = ctx;

	return {
		async adoptPane(request): Promise<MuxPaneRef | null> {
			const existing = registry.byPurpose(request.purpose);
			if (existing) return existing.ref;
			return await attempt(
				"adoptPane",
				async (live) => {
					const snapshot = await live.snapshot();
					for (const pane of snapshot.panes) {
						if (!hasOwnedPaneToken(pane.tokens)) continue;
						if (pane.tokens.role !== request.purpose) continue;
						if (registry.owns(pane.paneId)) continue;
						// Another workspace's pane belongs to another session's screen;
						// adopting it would retarget a surface the operator cannot see.
						if (detection.self.workspaceId !== null && pane.workspaceId !== detection.self.workspaceId) continue;
						// A dock whose recorded owner still runs is that session's dock, not a survivor:
						// adopting it would let this session close or hide it.
						const owner = Number(pane.tokens.pid);
						if (Number.isInteger(owner) && owner > 0 && owner !== process.pid && processAlive(owner)) continue;
						const ref: MuxPaneRef = { paneId: pane.paneId, tabId: pane.tabId, workspaceId: pane.workspaceId };
						registry.record(
							paneRecord(ref, {
								purpose: request.purpose,
								name: request.dock ?? request.label,
								label: request.label,
								openedAt: now(),
								adopted: true,
								...(pane.tokens.dock_key ? { dockKey: pane.tokens.dock_key } : {}),
							}),
						);
						// Crash recovery for a dock: the surviving pane takes the slot back so
						// geometry management resumes instead of a second dock opening.
						if (request.dock && docks) {
							// A survivor outside PanCode's own tab was parked by the session that died.
							const parked = detection.self.tabId !== null && ref.tabId !== detection.self.tabId;
							docks.adopt(request.dock, ref, { hidden: parked });
						}
						log("info", `mux adopted a ${request.purpose} pane left open by a previous session`);
						return ref;
					}
					return null;
				},
				null,
			);
		},

		docks(): ReadonlyArray<DockState> {
			return docks?.states() ?? [];
		},

		dockVisibility(slot: DockSlot): "visible" | "hidden" | "closed" {
			const state = docks?.stateFor(slot);
			if (!state) return "closed";
			return state.hidden ? "hidden" : "visible";
		},

		async hideDock(slot: DockSlot, hideOptions = {}): Promise<boolean> {
			const before = docks?.stateFor(slot);
			if (!docks || !before) return false;
			if (before.hidden) return true;
			const report = reporter(hideOptions.onFailure);
			return await attempt(
				"hideDock",
				async () => {
					const hidden = await docks.hide(slot);
					const after = docks.stateFor(slot);
					if (after) followMove(before.paneId, { paneId: after.paneId, tabId: after.tabId, workspaceId: "" });
					if (!hidden) report({ message: `the pane host did not move the ${slot} dock out of the layout` });
					return hidden;
				},
				false,
				(error) => report(failureFrom(error)),
			);
		},

		async showDock(slot: DockSlot, showOptions = {}): Promise<MuxPaneRef | null> {
			const before = docks?.stateFor(slot);
			if (!docks || !before) return null;
			if (!before.hidden) return { paneId: before.paneId, tabId: before.tabId, workspaceId: "" };
			const report = reporter(showOptions.onFailure);
			return await attempt(
				"showDock",
				async () => {
					const ref = await docks.show(slot, { onRefused: (message) => report({ message }) });
					if (ref !== null) followMove(before.paneId, ref);
					return ref;
				},
				null,
				(error) => report(failureFrom(error)),
			);
		},

		async closeDock(slot: DockSlot): Promise<boolean> {
			const state = docks?.stateFor(slot);
			if (!state) return false;
			return await closePane(state.paneId);
		},

		async reapParkedOrphans(): Promise<number> {
			return await attempt(
				"reapParkedOrphans",
				async (live) => {
					const snapshot = await live.snapshot();
					const parkedTabs = new Set(
						snapshot.tabs
							.filter((tab) => tab.label === PARKING_TAB_LABEL && tab.workspaceId === detection.self.workspaceId)
							.map((tab) => tab.tabId),
					);
					let reaped = 0;
					for (const pane of snapshot.panes) {
						if (!parkedTabs.has(pane.tabId) || !hasOwnedPaneToken(pane.tokens) || registry.owns(pane.paneId)) continue;
						// Limit crash-recovery reaping strictly to existing docks and the managed files tab;
						// unrelated parked utility/terminal panes are the operator's and survive.
						const isManagedOrphanSurface = Boolean(pane.tokens.dock) || pane.tokens.role === "files";
						if (!isManagedOrphanSurface) continue;
						const owner = Number(pane.tokens.pid);
						if (!Number.isInteger(owner) || owner <= 0 || processAlive(owner)) continue;
						await live.paneClose(pane.paneId).catch(() => undefined);
						reaped += 1;
					}
					if (reaped > 0) {
						log("info", `mux closed ${reaped} parked dock/files pane(s) left behind by a PanCode process that exited`);
					}
					return reaped;
				},
				0,
			);
		},
	};
}
