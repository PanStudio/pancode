// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import type { MuxDetection } from "../detect.js";
import type { DockController, DockSlot } from "../dock-controller.js";
import type { MuxPaneRegistry } from "../pane-registry.js";
import type { MuxClient } from "../socket-client.js";
import {
	MuxError,
	type MuxLog,
	type MuxOwnedTab,
	type MuxPaneKind,
	type MuxPanePlacement,
	type MuxPanePurpose,
	type MuxPaneRef,
	type PanesShareCapReason,
} from "../types.js";

/** Metadata source for everything PanCode's pane layer writes. */
export const METADATA_SOURCE = "pancode:mux";
/** Token every PanCode-created pane carries so orphans are findable. */
export const OWNER_TOKEN_KEY = "pancode_owner";
export const OWNER_TOKEN_VALUE = "pancode:mux";
/** herdr caps a metadata token value at 80 characters. */
export const TOKEN_VALUE_MAX = 80;

export interface MuxPaneOpenFailure {
	readonly message: string;
}

export interface MuxOpenUtilityPaneRequest {
	/** Request-scoped diagnostics; the pane-or-null best-effort result is unchanged. */
	onFailure?: (failure: MuxPaneOpenFailure) => void;
	argv: ReadonlyArray<string>;
	cwd: string;
	label: string;
	/** Unique PanCode-owned name for this pane; defaults to `label`. */
	name?: string;
	/** Category reported by `panes list`. */
	kind?: MuxPaneKind;
	/** Operator-facing pane title. Omitted when the caller wants the shell default. */
	title?: string;
	purpose?: MuxPanePurpose;
	/** Opaque file identity (at most 80 characters), persisted for dock adoption. */
	dockKey?: string;
	/**
	 * `right` (the default) splits the anchor only while PanCode keeps 60 columns, else stacks the pane under the
	 * dock column, else refuses through `onRefused`; `down` takes rows, never columns, and always splits the anchor.
	 */
	direction?: "right" | "down";
	/** High-level placement (`beside`, `below`, `tab`, `background`); overrides `direction` when set. */
	where?: MuxPanePlacement;
	/** Target tab name for `where: "tab"`, or an existing owned tab to split inside. */
	tab?: string;
	/** Requested split share (0.1..0.9) for a non-dock split, or return share for a background pane. */
	share?: number;
	/** A placement refusal, said to the operator: the pane would leave PanCode under its column floor. */
	onRefused?: (reason: string) => void;
	/** Reports the actual applied split share when an explicit `share` was clamped or capped. */
	onShareApplied?: (applied: { share: number; capped: boolean; capReason?: PanesShareCapReason }) => void;
	env?: Readonly<Record<string, string>>;
	/**
	 * Free text appended as the last argument. It travels in the pane's
	 * environment, never typed through the shell's line editor, so it may hold
	 * newlines and control characters.
	 */
	textArg?: string;
	/**
	 * Absolute path the pane's stdout is redirected into. Full-screen programs
	 * such as Yazi reopen `/dev/tty` (`CONOUT$` on Windows) for their interface
	 * when stdout is not a tty.
	 */
	stdoutPath?: string;
	/**
	 * Managed placement: the pane becomes this slot's dock, split from the
	 * anchor with the slot's direction and sized to `share` of the axis
	 * (clamped, cell-floored). `hidden` creates the pane in the session's
	 * parking tab instead, so the layout does not change until `showDock`.
	 * `minCells` raises the slot's cell floor for this pane, for a program that
	 * draws nothing useful below it.
	 */
	dock?: { slot: DockSlot; share?: number; hidden?: boolean; minCells?: number };
}

export interface AnchorlessParkedPane {
	tabId: string;
	share: number;
}

export interface MuxRuntimeContext {
	detection: MuxDetection;
	log: MuxLog;
	now: () => number;
	registry: MuxPaneRegistry;
	anchorPaneId: string | null;
	docks: DockController | null;
	/** Tracks parked background panes when no anchor pane (and therefore no dock controller) exists. */
	anchorlessParked: Map<string, AnchorlessParkedPane>;
	ownedTabs: Map<string, MuxOwnedTab>;
	exitedPanes: Map<string, { name: string; kind: MuxPaneKind; tabName: string }>;
	failedUtilityPanes: Set<string>;
	attempt: <T>(
		what: string,
		run: (live: MuxClient) => Promise<T>,
		fallback: T,
		onError?: (error: unknown) => void,
	) => Promise<T>;
	followMove: (previousPaneId: string, ref: MuxPaneRef) => void;
}

/** Drop entries from `ownedTabs` that are no longer present in `liveTabs`. */
export function pruneOwnedTabs(ownedTabs: Map<string, MuxOwnedTab>, liveTabs: ReadonlyArray<{ tabId: string }>): void {
	const liveIds = new Set(liveTabs.map((entry) => entry.tabId));
	for (const id of [...ownedTabs.keys()]) {
		if (!liveIds.has(id)) ownedTabs.delete(id);
	}
}

export function hasOwnedPaneToken(tokens: Readonly<Record<string, string>>): boolean {
	return tokens[OWNER_TOKEN_KEY] === OWNER_TOKEN_VALUE;
}

/** Safe session-facing wording for a pane-host or transport error; raw wire errors and socket paths stay in debug logs. */
export function safeMuxFailureMessage(error: unknown): string {
	if (error instanceof MuxError) {
		switch (error.kind) {
			case "transport":
				return "the pane host is not reachable";
			case "timeout":
				return "the pane host did not answer in time";
			case "aborted":
				return "the pane request was cancelled";
			case "feature_disabled":
				return "this pane action is disabled in the pane host";
			case "not_found":
				return "the requested pane no longer exists";
			case "agent_blocked":
				return "the peer is waiting on its operator";
			case "agent_prompt_stalled":
				return "the peer did not start working on the prompt";
			default:
				return "the pane host declined the request";
		}
	}
	if (error instanceof Error && error.message.length > 0) return error.message;
	return "the pane operation failed";
}

export function failureFrom(error: unknown): MuxPaneOpenFailure {
	return { message: safeMuxFailureMessage(error) };
}

export function reporter(
	onFailure: ((failure: MuxPaneOpenFailure) => void) | undefined,
): (failure: MuxPaneOpenFailure) => void {
	return (failure: MuxPaneOpenFailure): void => {
		try {
			onFailure?.(failure);
		} catch {
			// Diagnostics must not break the best-effort contract.
		}
	};
}
