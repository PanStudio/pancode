// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The pane layer's cross-domain surface.
 *
 * Every method is best-effort. A mux failure never fails a dispatch, never
 * throws at a caller, and never blocks the event loop on a dead socket: it logs
 * and degrades to `available() === false`, which the consumers read as "use the
 * native fleet surfaces instead". That is why every method here returns a
 * fallback value rather than rejecting.
 *
 * Two ownership rules run through the whole file. PanCode acts only on panes it
 * created, tracked in `pane-registry.ts` and tagged with the `pancode_owner`
 * metadata token so `pancode doctor` can find orphans. PanCode can also focus, zoom or report its own hosting pane.
 *
 * Runs are viewed through the workers-view watch pane
 * (src/interactive/watch-pane.ts). This single utility pane follows a selection
 * file, opens on operator demand, and is retargeted by file writes that never
 * touch this socket. Dispatch does not create per-run viewer panes.
 */

import type { DomainContract } from "../../core/domain-loader.js";
import type { MuxDetection } from "./detect.js";
import { createDockController, type DockController, type DockSlot, type DockState } from "./dock-controller.js";
import { createPaneRegistry, type MuxPaneRegistry } from "./pane-registry.js";
import {
	type ArrangeTabResult,
	createTabLayoutOps,
	type MuxCloseTabResult,
	type MuxPaneOutputWaitOutcome,
} from "./runtime/arrange.js";
import {
	METADATA_SOURCE,
	type MuxOpenUtilityPaneRequest,
	type MuxPaneOpenFailure,
	type MuxRuntimeContext,
	pruneOwnedTabs,
	safeMuxFailureMessage,
} from "./runtime/context.js";
import { createDockAndAdoptOps } from "./runtime/docks-and-adopt.js";
import { openUtilityPaneImpl } from "./runtime/open-utility.js";
import type { MuxClient, MuxSubscription } from "./socket-client.js";
import {
	findOwnedTabByName,
	type MuxAgentState,
	MuxError,
	type MuxEvent,
	type MuxLog,
	type MuxOpenedPaneRef,
	type MuxOwnedTab,
	type MuxPaneKind,
	type MuxPanePurpose,
	type MuxPaneRecord,
	type MuxPaneRef,
	type MuxResizePaneResult,
	type MuxSelfReport,
	type MuxSnapshot,
	type MuxTabLayout,
	type MuxWakePaneResult,
} from "./types.js";

export type { MuxOpenUtilityPaneRequest, MuxPaneOpenFailure };

/** Agent-authority source for PanCode's own hosting pane, per SA-3. */
const SELF_AGENT_SOURCE = "pancode:coder";
/** How long `available()` stays false after a transport failure before probing again. */
const DEGRADE_COOLDOWN_MS = 5_000;

const MUX_INTERRUPT_KEYS = ["esc", "ctrl+c"] as const;
export type MuxInterruptKey = (typeof MUX_INTERRUPT_KEYS)[number];

export type MuxPromptOutcome =
	| { status: "sent" }
	/** `unsupported`: the host admits prompts only for agent kinds it supports natively. */
	| { status: "refused"; why: "blocked" | "no-agent" | "not-owned" | "unsupported" }
	| { status: "failed"; reason: string };

export interface MuxContract extends DomainContract {
	/** Connected to PanCode's pane host and the socket is currently healthy. */
	available(): boolean;
	/**
	 * The host detection result, with the socket it answered on. `/panes` and
	 * `pancode doctor` read it.
	 */
	detection(): Readonly<MuxDetection>;
	openUtilityPane(request: MuxOpenUtilityPaneRequest): Promise<MuxOpenedPaneRef | null>;
	/** Close one PanCode-created pane by pane id. Refuses a pane PanCode did not create. */
	closePane(paneId: string): Promise<boolean>;
	/** Current pane width from mux geometry; null when it cannot be read. */
	paneWidth(paneId: string): Promise<number | null>;
	/** The recent terminal text of one PanCode-created pane, or null when it cannot be read. */
	readPane(paneId: string, lines: number): Promise<{ text: string; truncated: boolean } | null>;
	/**
	 * Submit a prompt to the agent in one PanCode-created pane through the host's
	 * own admission, and only through it: a host refusal stays a refusal, and
	 * nothing is typed into the pane by any other route. `refused` carries why.
	 */
	promptPane(paneId: string, text: string): Promise<MuxPromptOutcome>;
	/**
	 * Interrupt whatever is running in one PanCode-created pane. The only keys this
	 * layer ever presses on its own are these two, because neither can accept
	 * an approval. False when the pane is not PanCode's or the host refused.
	 */
	interruptPane(paneId: string, key: MuxInterruptKey): Promise<boolean>;
	/**
	 * The pane host's view of one PanCode-created pane: which agent it recognizes
	 * there, if any, and that agent's state. Null when the pane is gone or the
	 * host could not be asked, which callers must not read as any state at all.
	 */
	paneAgent(
		paneId: string,
		options?: { timeoutMs?: number; signal?: AbortSignal },
	): Promise<{ agent: string | null; state: MuxAgentState; tokens: Readonly<Record<string, string>> } | null>;
	/**
	 * Publish, or with null withdraw, one metadata token on PanCode's own hosting
	 * pane. The peer inbox id travels this way; a value over the host's 80
	 * character limit is refused here rather than truncated there.
	 */
	advertiseSelfToken(key: string, value: string | null): Promise<boolean>;
	/**
	 * Re-adopt one pane of the given purpose that outlived the process that made
	 * it. A fresh `session.snapshot` is scanned for a pane carrying PanCode's owner
	 * token and a matching `role` token; the first hit is recorded and returned.
	 * This is what stops a restarted session's Enter-in-the-workers-view from
	 * opening a second watch pane beside the surviving one.
	 */
	adoptPane(request: { purpose: MuxPanePurpose; label: string; dock?: DockSlot }): Promise<MuxPaneRef | null>;
	/**
	 * Focus one PanCode-created pane, switching the user's view to it (pane.focus
	 * moves the focused tab too). Explicit-request only; refuses foreign panes.
	 */
	focusPane(paneId: string): Promise<boolean>;
	/** Zoom one PanCode-created pane on, off, or toggled. Zooming steals focus; same rule as focusPane. */
	zoomPane(paneId: string, mode: "on" | "off" | "toggle"): Promise<boolean>;
	/** Zoom or unzoom PanCode's own anchor pane. */
	zoomSelf(mode: "on" | "off" | "toggle"): Promise<boolean>;
	/** Set an owned pane's share of its split (or remembered share while parked), enforcing PanCode's 60-column floor. */
	resizePane(paneId: string, share: number): Promise<MuxResizePaneResult>;
	/** Park any owned pane into the shared parking tab with its process alive; returns its post-move ref or null. */
	parkPane(paneId: string): Promise<MuxPaneRef | null>;
	/** Bring a parked owned pane back to its remembered tab, side, neighbor and share, returning its post-move ref. */
	wakePane(paneId: string, options?: { onRefused?: (reason: string) => void }): Promise<MuxWakePaneResult>;
	/** True while an owned pane is parked (dock or named pane). */
	isParked(paneId: string): boolean;
	/** Rearrange live panes in an owned tab (or PanCode's own tab when omitted). */
	arrangeTab(request: { tab?: string; layout: MuxTabLayout }): Promise<ArrangeTabResult>;
	/** Tabs PanCode created in this workspace, reconciled on live reads. */
	ownedTabs(): ReadonlyArray<MuxOwnedTab>;
	/** Logical owned tab names remembered by parked panes whose tab may have closed while empty. */
	parkedTabNames(): ReadonlyArray<string>;
	/** Parked pane ids belonging to a logical owned tab (by live tab id or remembered tab name). */
	parkedPaneIdsForTab(tabId: string | null, tabName: string): ReadonlyArray<string>;
	/** Focus an owned tab by id. Refuses unowned tabs. */
	focusTab(tabId: string): Promise<boolean>;
	/** Rename an owned tab by id. Refuses unowned tabs. */
	renameTab(tabId: string, name: string): Promise<boolean>;
	/** Rename an owned pane by id. Refuses unowned panes. */
	renamePane(paneId: string, name: string): Promise<boolean>;
	/** Close owned panes in an owned tab; never closes foreign panes or self. */
	closeTab(tabId: string): Promise<MuxCloseTabResult>;
	/** Fresh snapshot of the host's live tabs and panes, or null when unreachable. */
	liveSnapshot(): Promise<MuxSnapshot | null>;
	/** Named panes whose process exited and that have not been reopened or closed yet. */
	exitedPanes(): ReadonlyArray<{ name: string; kind: MuxPaneKind; tabName: string }>;
	/** Clear one exited pane entry by name; true when an entry was removed. */
	forgetExited(name: string): boolean;
	/** Block until an owned pane's output matches a substring or regex, or the budget expires. */
	waitForPaneOutput(
		paneId: string,
		request: { match: string; regex?: boolean; lines?: number; timeoutMs: number; signal?: AbortSignal },
	): Promise<MuxPaneOutputWaitOutcome>;
	/**
	 * Bring keyboard focus back to PanCode's own hosting pane. This is the return
	 * half of every explicit pane interaction: a pick in the files pane, a
	 * toggle that closed a pane the operator was looking at. False when the anchor is absent or cannot be focused.
	 */
	focusSelf(): Promise<boolean>;
	/**
	 * Leave zoom on the tab that hosts PanCode, so a dock split from the anchor is
	 * visible again. A zoomed tab hides every pane but one; opening or focusing
	 * the files pane behind a zoom would report success for a pane the operator
	 * cannot see. False when nothing was zoomed or the anchor cannot be reached.
	 */
	unzoomSelf(): Promise<boolean>;
	/** Live dock geometry states, for `/panes` status. */
	docks(): ReadonlyArray<DockState>;
	/** Whether a slot's dock is in the layout, parked in the hidden tab, or not running. */
	dockVisibility(slot: DockSlot): "visible" | "hidden" | "closed";
	/**
	 * Park a visible dock in the session's parking tab. Its process keeps
	 * running and `showDock` brings it back where it was. True when the dock is
	 * hidden afterwards; failure reasons go to `onFailure`.
	 */
	hideDock(slot: DockSlot, options?: { onFailure?: (failure: MuxPaneOpenFailure) => void }): Promise<boolean>;
	/**
	 * Return a hidden dock to its slot at its remembered share. Leaves zoom only
	 * when herdr refuses the move for it, and never focuses the dock (`focusPane`
	 * is the explicit half). Null when the slot has no dock or the anchor is too small.
	 */
	showDock(slot: DockSlot, options?: { onFailure?: (failure: MuxPaneOpenFailure) => void }): Promise<MuxPaneRef | null>;
	/** End a dock's process for real, visible or hidden. False when the slot is empty. */
	closeDock(slot: DockSlot): Promise<boolean>;
	/**
	 * Close parked docks and parked files tabs a dead PanCode process left behind
	 * in this workspace. A crash skips `shutdown`, and a parked pane is out of
	 * sight, so a hidden extension pane or files tab could otherwise keep running
	 * with nothing on screen. Panes a live process owns, visible docks, and
	 * unrelated parked utility/terminal panes are never touched. Returns how many
	 * were closed.
	 */
	reapParkedOrphans(): Promise<number>;
	/**
	 * Called when a pane PanCode owns leaves, whether the user closed it or the
	 * program in it exited. Callers record it and do not reopen: a closed pane
	 * is a decision, not a fault.
	 */
	onPaneGone(handler: (record: MuxPaneRecord) => void): () => void;
	/**
	 * Called when an owned pane moves (whether the host preserves or rewrites its
	 * pane id), so controllers follow the replacement ref immediately.
	 */
	onPaneMoved?(handler: (move: { previousPaneId: string; ref: MuxPaneRef }) => void): () => void;
	/** Panes PanCode created, with their purpose. */
	list(): ReadonlyArray<MuxPaneRecord>;
	/**
	 * Report PanCode's own state on its hosting pane (SA-3). Returns false when
	 * there is no connected hosting pane.
	 */
	reportSelf(report: MuxSelfReport): Promise<boolean>;
	shutdown(): Promise<void>;
}

interface MuxRuntimeOptions {
	detection: MuxDetection;
	client: MuxClient | null;
	log?: MuxLog;
	now?: () => number;
}

/** The contract plus the lifecycle handles the domain extension drives. */
interface MuxRuntime {
	contract: MuxContract;
	start(): Promise<void>;
	stop(): Promise<void>;
	/** Test seam: the registry the contract reconciles against. */
	registry: MuxPaneRegistry;
}

export function createMuxRuntime(options: MuxRuntimeOptions): MuxRuntime {
	const { detection, client } = options;
	const log = options.log ?? ((): void => undefined);
	const now = options.now ?? Date.now;
	const registry = createPaneRegistry();
	const anchorPaneId = detection.self.paneId;
	const ownedTabs = new Map<string, MuxOwnedTab>();
	const exitedPanes = new Map<string, { name: string; kind: MuxPaneKind; tabName: string }>();
	const failedUtilityPanes = new Set<string>();
	/** The managed dock tier needs an anchor pane to split from. */
	const docks: DockController | null =
		client !== null && anchorPaneId !== null
			? createDockController({
					client,
					anchorPaneId,
					log,
					leaveZoom: async () => {
						await client.paneZoom(anchorPaneId, "off");
					},
					isOwnedPane: (paneId) => registry.owns(paneId),
					tabNameFor: (tabId) => ownedTabs.get(tabId)?.name ?? null,
					isManagedFilesTab: (tabId) => ownedTabs.get(tabId)?.managedFiles === true,
					liveTabIdForName: (name) => findOwnedTabByName(ownedTabs.values(), name)?.tabId ?? null,
					onTabRecreated: (tabId, workspaceId, name, managedFiles) => {
						const existing = ownedTabs.get(tabId);
						if (existing && managedFiles && existing.managedFiles !== true) return;
						ownedTabs.set(tabId, {
							tabId,
							workspaceId,
							name,
							...(managedFiles ? { managedFiles: true } : {}),
						});
					},
				})
			: null;

	let healthy = client !== null;
	let probeHealthAt = 0;
	let stopped = false;
	let subscription: MuxSubscription | null = null;
	const paneGoneHandlers = new Set<(record: MuxPaneRecord) => void>();
	const paneMovedHandlers = new Set<(move: { previousPaneId: string; ref: MuxPaneRef }) => void>();

	const degrade = (what: string, error: unknown): void => {
		const message = error instanceof Error ? error.message : String(error);
		const transport = error instanceof MuxError && (error.kind === "transport" || error.kind === "timeout");
		if (transport) {
			healthy = false;
			probeHealthAt = now() + DEGRADE_COOLDOWN_MS;
		}
		log("debug", `mux ${what} failed: ${message}`);
		if (transport) log("warning", safeMuxFailureMessage(error));
	};

	const usable = (): boolean => {
		if (stopped || client === null || detection.socketPath === null) return false;
		return healthy || now() >= probeHealthAt;
	};

	/**
	 * Runs one mux interaction and swallows everything it can throw. The fallback
	 * is what the caller sees when the pane layer is not there, which is the same
	 * value it sees in `none` mode.
	 */
	const attempt = async <T>(
		what: string,
		run: (live: MuxClient) => Promise<T>,
		fallback: T,
		onError?: (error: unknown) => void,
	): Promise<T> => {
		if (!usable() || client === null) return fallback;
		try {
			const value = await run(client);
			healthy = true;
			return value;
		} catch (error) {
			degrade(what, error);
			onError?.(error);
			return fallback;
		}
	};

	/**
	 * Carries a registry record, dock controller state, and move listeners to the
	 * pane's post-move identity (whether the host preserved or rewrote `paneId`).
	 * Idempotent: the `pane.moved` push and the move's own response both land
	 * here, in either order.
	 */
	const followMove = (previousPaneId: string, ref: MuxPaneRef): void => {
		const held = registry.forget(previousPaneId) ?? registry.byPaneId(ref.paneId);
		if (!held) return;
		const nextRef: MuxPaneRef = { ...ref, workspaceId: ref.workspaceId || held.ref.workspaceId };
		registry.record({ ...held, ref: nextRef });
		docks?.notePaneMoved(previousPaneId, nextRef.paneId, nextRef.tabId);
		for (const handler of paneMovedHandlers) {
			try {
				handler({ previousPaneId, ref: nextRef });
			} catch (error) {
				log("debug", `mux pane-moved handler threw: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
	};

	const notifyPaneGone = (record: MuxPaneRecord): void => {
		for (const handler of paneGoneHandlers) {
			try {
				handler(record);
			} catch (error) {
				log("debug", `mux pane-gone handler threw: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
	};

	/**
	 * Reconcile tracked ownership against one authoritative host snapshot.
	 * Shared by reconnect resync and explicit successful `liveSnapshot()` calls:
	 * drops confirmed absent records (notifying owners once), updates live
	 * tab/workspace moves, and prunes retired owned tabs.
	 */
	const reconcileSnapshot = (snapshot: MuxSnapshot, source: "resync" | "snapshot"): void => {
		pruneOwnedTabs(ownedTabs, snapshot.tabs);
		const dropped = registry.reconcile(snapshot.panes.map((pane) => pane.paneId));
		for (const record of dropped) {
			docks?.notePaneGone(record.ref.paneId);
			failedUtilityPanes.delete(record.ref.paneId);
			notifyPaneGone(record);
		}
		const byId = new Map(snapshot.panes.map((pane) => [pane.paneId, pane]));
		for (const record of registry.list()) {
			const livePane = byId.get(record.ref.paneId);
			if (livePane && (livePane.tabId !== record.ref.tabId || livePane.workspaceId !== record.ref.workspaceId)) {
				followMove(record.ref.paneId, {
					paneId: livePane.paneId,
					tabId: livePane.tabId,
					workspaceId: livePane.workspaceId,
				});
			}
		}
		if (dropped.length > 0) {
			log(
				"info",
				source === "resync"
					? `mux reconciled ${dropped.length} pane(s) closed while the socket was down`
					: `mux reconciled ${dropped.length} absent pane(s) from live snapshot`,
			);
		}
	};

	const closePane = async (paneId: string): Promise<boolean> => {
		// The ownership rule, restated for the operator-facing path: `/panes
		// close` addresses panes by id and must refuse anything the registry
		// does not hold.
		if (!registry.owns(paneId)) return false;
		return await attempt(
			"closePane",
			async (live) => {
				await live.paneClose(paneId);
				registry.forget(paneId);
				// Dock state must fall with the registry entry, not ride on the async
				// pane.closed push: if the event subscription failed at start(), no
				// push ever comes, and a slot pointing at a dead pane makes every
				// later dock open return the corpse.
				docks?.notePaneGone(paneId);
				return true;
			},
			false,
		);
	};

	const runtimeCtx: MuxRuntimeContext = {
		detection,
		log,
		now,
		registry,
		anchorPaneId,
		docks,
		ownedTabs,
		exitedPanes,
		failedUtilityPanes,
		attempt,
		followMove,
		reconcileSnapshot,
	};
	const dockAndAdoptOps = createDockAndAdoptOps(runtimeCtx, closePane);

	const onEvent = (event: MuxEvent): void => {
		if (event.kind === "layout.updated") {
			docks?.noteLayoutUpdated(event.geometry);
			return;
		}
		if (event.kind === "pane.moved") {
			// Protocol 22 `pane.move` may preserve or rewrite `paneId`; always follow
			// the pushed replacement ref so registry, dock state, and consumers stay
			// aligned regardless of host behavior.
			if (registry.owns(event.previousPaneId) || registry.owns(event.paneId)) {
				followMove(event.previousPaneId, {
					paneId: event.paneId,
					tabId: event.tabId,
					workspaceId: event.workspaceId,
				});
			}
			return;
		}
		docks?.notePaneGone(event.paneId);
		failedUtilityPanes.delete(event.paneId);
		const dropped = registry.forget(event.paneId);
		if (dropped) {
			const name = dropped.name ?? dropped.label;
			if (event.kind === "pane.exited") {
				exitedPanes.set(name.toLowerCase(), {
					name,
					kind: dropped.kind ?? (dropped.purpose === "utility" ? "utility" : "view"),
					tabName: ownedTabs.get(dropped.ref.tabId)?.name ?? "main",
				});
			} else {
				exitedPanes.delete(name.toLowerCase());
			}
			log("debug", `mux pane ${event.paneId} left on ${event.kind}; dropped from the registry`);
			notifyPaneGone(dropped);
		}
	};

	const contract: MuxContract = {
		available(): boolean {
			return usable();
		},

		detection(): Readonly<MuxDetection> {
			return detection;
		},

		openUtilityPane(request: MuxOpenUtilityPaneRequest): Promise<MuxOpenedPaneRef | null> {
			return openUtilityPaneImpl(runtimeCtx, request);
		},

		closePane,

		// The methods below are how the model drives a peer it handed off to.
		// They carry the same ownership rule as `closePane`: a pane the registry
		// does not hold is never read from or typed into.
		async paneWidth(paneId: string): Promise<number | null> {
			if (!registry.owns(paneId)) return null;
			return await attempt(
				"paneWidth",
				async (live) => {
					const geometry = await live.paneLayout(paneId);
					return geometry.panes.find((pane) => pane.paneId === paneId)?.rect.width ?? null;
				},
				null,
			);
		},

		async readPane(paneId: string, lines: number): Promise<{ text: string; truncated: boolean } | null> {
			if (!registry.owns(paneId)) return null;
			return await attempt(
				"readPane",
				async (live) => {
					const read = await live.paneRead({ paneId, lines });
					return { text: read.text, truncated: read.truncated };
				},
				null,
			);
		},

		async promptPane(paneId: string, text: string): Promise<MuxPromptOutcome> {
			if (!registry.owns(paneId)) return { status: "refused", why: "not-owned" };
			if (!usable() || client === null) return { status: "failed", reason: "the pane host is not reachable" };
			try {
				await client.agentPrompt(paneId, text);
				healthy = true;
				return { status: "sent" };
			} catch (error) {
				// The host's refusals are answers, not faults, and must not degrade
				// the pane layer the way a dead socket does. None of them is worked
				// around: `agent_not_ready` is what herdr answers for an agent kind it
				// does not support natively, which includes a second PanCode (measured
				// on 0.9.3; `agent.start` rejects the kind at 0.7.5 and 0.9.3 alike),
				// and typing the text in by another route would be PanCode deciding to
				// admit what the host declined.
				if (error instanceof MuxError && error.kind === "agent_blocked") return { status: "refused", why: "blocked" };
				if (error instanceof MuxError && error.kind === "not_found") return { status: "refused", why: "no-agent" };
				if (error instanceof MuxError && error.wireCode === "agent_not_ready") {
					return { status: "refused", why: "unsupported" };
				}
				degrade("promptPane", error);
				return { status: "failed", reason: safeMuxFailureMessage(error) };
			}
		},

		async interruptPane(paneId: string, key: MuxInterruptKey): Promise<boolean> {
			if (!registry.owns(paneId) || !MUX_INTERRUPT_KEYS.includes(key)) return false;
			return await attempt(
				"interruptPane",
				async (live) => {
					await live.paneSendKeys(paneId, [key]);
					return true;
				},
				false,
			);
		},

		async paneAgent(
			paneId: string,
			options: { timeoutMs?: number; signal?: AbortSignal } = {},
		): Promise<{ agent: string | null; state: MuxAgentState; tokens: Readonly<Record<string, string>> } | null> {
			const ref = registry.list().find((record) => record.ref.paneId === paneId)?.ref;
			if (ref === undefined || !usable() || client === null) return null;
			try {
				const pane = (await client.paneList(ref.workspaceId, options)).find((candidate) => candidate.paneId === paneId);
				healthy = true;
				return pane === undefined ? null : { agent: pane.agent, state: pane.agentState, tokens: pane.tokens };
			} catch (error) {
				// A cancelled request says nothing about the host's health.
				if (!(error instanceof MuxError && error.kind === "aborted")) degrade("paneAgent", error);
				return null;
			}
		},

		adoptPane: dockAndAdoptOps.adoptPane,

		async focusPane(paneId: string): Promise<boolean> {
			// Ownership first: focusing the user's own panes stays off the table
			// even though the wire allows it.
			if (!registry.owns(paneId)) return false;
			return await attempt(
				"focusPane",
				async (live) => {
					await live.paneFocus(paneId);
					return true;
				},
				false,
			);
		},

		async zoomPane(paneId: string, mode: "on" | "off" | "toggle"): Promise<boolean> {
			if (!registry.owns(paneId)) return false;
			return await attempt(
				"zoomPane",
				async (live) => {
					const result = await live.paneZoom(paneId, mode);
					// A toggle always changes state; on/off report false when already there.
					return result.changed;
				},
				false,
			);
		},

		...createTabLayoutOps(runtimeCtx),

		async focusSelf(): Promise<boolean> {
			if (anchorPaneId === null) return false;
			return await attempt(
				"focusSelf",
				async (live) => {
					await live.paneFocus(anchorPaneId);
					return true;
				},
				false,
			);
		},

		async unzoomSelf(): Promise<boolean> {
			if (anchorPaneId === null) return false;
			return await attempt(
				"unzoomSelf",
				async (live) => {
					const result = await live.paneZoom(anchorPaneId, "off");
					return result.changed;
				},
				false,
			);
		},

		docks: dockAndAdoptOps.docks,
		dockVisibility: dockAndAdoptOps.dockVisibility,
		hideDock: dockAndAdoptOps.hideDock,
		showDock: dockAndAdoptOps.showDock,
		closeDock: dockAndAdoptOps.closeDock,
		reapParkedOrphans: dockAndAdoptOps.reapParkedOrphans,

		onPaneGone(handler: (record: MuxPaneRecord) => void): () => void {
			paneGoneHandlers.add(handler);
			return () => {
				paneGoneHandlers.delete(handler);
			};
		},

		onPaneMoved(handler: (move: { previousPaneId: string; ref: MuxPaneRef }) => void): () => void {
			paneMovedHandlers.add(handler);
			return () => {
				paneMovedHandlers.delete(handler);
			};
		},

		list(): ReadonlyArray<MuxPaneRecord> {
			return registry.list();
		},

		async advertiseSelfToken(key: string, value: string | null): Promise<boolean> {
			const paneId = detection.self.paneId;
			if (detection.socketPath === null || !paneId) return false;
			if (value !== null && value.length > 80) return false;
			return await attempt(
				"advertiseSelfToken",
				async (live) => {
					await live.paneReportMetadata({ paneId, source: METADATA_SOURCE, tokens: { [key]: value } });
					return true;
				},
				false,
			);
		},

		async reportSelf(report: MuxSelfReport): Promise<boolean> {
			const paneId = detection.self.paneId;
			if (detection.socketPath === null || !paneId) return false;
			return await attempt(
				"reportSelf",
				async (live) => {
					await live.paneReportAgent({
						paneId,
						source: SELF_AGENT_SOURCE,
						agent: "pancode",
						state: report.state,
						...(report.message ? { message: report.message } : {}),
						// No sequence number, on purpose. herdr keeps a high-water mark
						// per source that survives a release, and once a source has sent
						// one it drops every report that carries none or a lower one
						// (measured on 0.7.5 and 0.9.3). A counter that restarts with the
						// process would therefore lock a restarted PanCode out of its own
						// pane. Ordering needs no number here: these reports are sent one
						// at a time on an awaited chain, and a PanCode that has exited has no
						// request in flight to arrive late.
					});
					if (report.tokens || report.stateLabels || report.ttlMs !== undefined) {
						await live.paneReportMetadata({
							paneId,
							source: METADATA_SOURCE,
							...(report.tokens ? { tokens: report.tokens } : {}),
							...(report.stateLabels ? { stateLabels: report.stateLabels } : {}),
							...(report.ttlMs !== undefined ? { ttlMs: report.ttlMs } : {}),
						});
					}
					return true;
				},
				false,
			);
		},

		async shutdown(): Promise<void> {
			if (stopped) return;
			stopped = true;
			subscription?.close();
			subscription = null;
			paneGoneHandlers.clear();
			paneMovedHandlers.clear();
			// Docks close with the session: a native application takes its windows
			// with it. A crash never reaches this method, which is exactly what
			// leaves dock panes behind for the next session's adoption path.
			// Unmanaged utility panes are the operator's and stay open.
			if (client) {
				for (const paneId of new Set([...failedUtilityPanes, ...(docks?.paneIds() ?? [])])) {
					await client.paneClose(paneId).catch(() => undefined);
					registry.forget(paneId);
				}
				failedUtilityPanes.clear();
				docks?.clear();
			}
			if (client) await client.close().catch(() => undefined);
		},
	};

	const start = async (): Promise<void> => {
		if (detection.socketPath === null || client === null) return;
		try {
			// Always subscribe to `pane.moved` (even without a dock anchor) so owned
			// tabs such as the dedicated files tab follow replacement refs immediately.
			const kinds: ("pane.closed" | "pane.exited" | "pane.moved" | "layout.updated")[] = [
				"pane.closed",
				"pane.exited",
				"pane.moved",
			];
			if (docks) kinds.push("layout.updated");
			subscription = await client.subscribe(kinds, onEvent, {
				onResync: (snapshot) => {
					// A reconnect means events were missed. The snapshot is the authority
					// on which panes still exist, so anything PanCode thinks it owns that is
					// absent from it is gone.
					reconcileSnapshot(snapshot, "resync");
				},
			});
		} catch (error) {
			degrade("event subscription", error);
		}
	};

	return { contract, start, stop: contract.shutdown, registry };
}
