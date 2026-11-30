// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Collectives, beside Fleet Runs (agentives spec 8, V2): the session's collectives as a list, and the selected one's
 * detail in place under it. The operator reads as the session's coordinator, through the session-control view
 * contract only; a fork's inherited collectives come with the rights the contract gives them.
 *
 * The view follows the ledger live: the follower subscribes before its snapshot, takes coalesced `ledger.appended`
 * wakes at 10 Hz, and resyncs whenever the contract says so. A slow poll backs the hub up, and is the only way the
 * view keeps up on a host without one. Closing the view stops both.
 */

import { join } from "node:path";
import type { TelemetryHub } from "../core/telemetry/hub.js";
import type { Component, OverlayHandle, TUI } from "../engine/tui.js";
import { isKeyRelease, matchesKey } from "../engine/tui.js";
import {
	COLLECTIVES_VIEW_COALESCE_MS,
	type CollectivesViewFollower,
	createCollectivesViewFollower,
	createCollectivesViewService,
	resolveSessionCollectivesScope,
} from "../session-control/collectives-view.js";
import {
	type CollectivesModel,
	collectiveDetailLines,
	collectiveRowLines,
	collectivesEscapeEntry,
	collectivesHeaderLines,
	collectivesHintEntries,
	collectivesModel,
} from "./collectives-view-model.js";
import { buildResponsiveHint, centeredWindow, type RowBudgetedBody, showPancodeOverlayFrame } from "./overlay-frame.js";
import { emptyState, pancodeTheme, positionRow } from "./theme/index.js";
import { skinEpoch } from "./theme/tokens.js";

/** How often the view reads the ledger when no hub wake came; the hub carries live updates when there is one. */
export const COLLECTIVES_POLL_MS = 1_000;
const MIN_LIST_ROWS = 3;

export interface CollectivesOverlayDeps {
	readonly stateDir: string;
	/** The session whose ledger the view reads; null before the session has one. */
	readonly sessionId: string | null;
	readonly bus?: Pick<TelemetryHub, "subscribe">;
	readonly width: number;
	readonly onClose: () => void;
	/** Swap this frame for Fleet Runs; absent, the view offers no swap. */
	readonly onFleetRuns?: () => void;
	readonly requestRender: () => void;
	/** Test seams. */
	readonly follow?: (onUpdate: () => void) => CollectivesViewFollower;
	readonly setInterval?: (fn: () => void, ms: number) => unknown;
	readonly clearInterval?: (handle: unknown) => void;
}

/** Why the view has nothing to show, when it is not just an empty ledger. */
type Unavailable = { readonly reason: string };

function collectiveKey(collective: { readonly ledger: string; readonly id: string }): string {
	return `${collective.ledger}/${collective.id}`;
}

class CollectivesBody implements Component, RowBudgetedBody {
	private model: CollectivesModel | null = null;
	private unavailable: Unavailable | null = null;
	private selectedKey: string | null = null;
	private detailOpen = false;
	private detailTop = 0;
	private detailPage = 1;
	private rows = 0;
	private renderMemo: {
		key: string;
		model: CollectivesModel | null;
		unavailable: Unavailable | null;
		lines: string[];
	} | null = null;

	constructor(private readonly deps: CollectivesOverlayDeps) {}

	setBodyRows(rows: number): void {
		this.rows = Math.max(0, Math.floor(rows));
	}

	update(model: CollectivesModel): void {
		this.model = model;
		this.unavailable = null;
		const keys = model.collectives.map(collectiveKey);
		if (this.selectedKey === null || !keys.includes(this.selectedKey)) this.selectedKey = keys[0] ?? null;
		if (this.selectedKey === null) this.detailOpen = false;
	}

	fail(reason: string): void {
		this.unavailable = { reason };
	}

	isDetailOpen(): boolean {
		return this.detailOpen;
	}

	private selectedIndex(): number {
		const collectives = this.model?.collectives ?? [];
		return Math.max(
			0,
			collectives.findIndex((collective) => collectiveKey(collective) === this.selectedKey),
		);
	}

	private select(delta: -1 | 1): void {
		const collectives = this.model?.collectives ?? [];
		if (collectives.length === 0) return;
		const next = Math.max(0, Math.min(collectives.length - 1, this.selectedIndex() + delta));
		const target = collectives[next];
		const key = target === undefined ? null : collectiveKey(target);
		if (key !== this.selectedKey) this.detailTop = 0;
		this.selectedKey = key;
	}

	render(width: number): string[] {
		const theme = pancodeTheme();
		const safeWidth = Math.max(20, Math.floor(width));
		const cacheKey = (detailTop: number): string =>
			`${safeWidth}|${this.rows}|${skinEpoch()}|${this.selectedKey ?? ""}|${this.detailOpen ? 1 : 0}|${detailTop}`;
		const memo = this.renderMemo;
		if (
			memo !== null &&
			memo.model === this.model &&
			memo.unavailable === this.unavailable &&
			memo.key === cacheKey(this.detailTop)
		) {
			return memo.lines;
		}
		const remember = (lines: string[]): string[] => {
			this.renderMemo = {
				key: cacheKey(this.detailTop),
				model: this.model,
				unavailable: this.unavailable,
				lines,
			};
			return lines;
		};
		if (this.unavailable !== null) {
			return remember(
				emptyState(theme, this.unavailable.reason, safeWidth, {
					remedy: "Esc closes this view.",
				}),
			);
		}
		const model = this.model;
		if (model === null) return remember(emptyState(theme, "Reading the session's collectives.", safeWidth));
		const header = collectivesHeaderLines(theme, model, { live: this.deps.bus !== undefined, width: safeWidth });
		if (model.rows.length === 0) {
			return remember([
				...header,
				...emptyState(theme, "No collectives in this session yet.", safeWidth, {
					remedy: "A collective appears here when the session opens one; a fork shows its parent's here too.",
				}),
			]);
		}
		const budget = this.rows > 0 ? Math.max(MIN_LIST_ROWS, this.rows - header.length) : Number.POSITIVE_INFINITY;
		const selected = this.selectedIndex();
		const open = this.detailOpen ? model.collectives[selected] : undefined;
		const detail = open === undefined ? [] : collectiveDetailLines(theme, open, safeWidth);
		// The list keeps the room it needs up to a third of the body when the detail is open, so both stay readable.
		const listCap = this.detailOpen ? Math.max(MIN_LIST_ROWS, Math.floor(budget / 3)) : budget;
		const listRows = Math.min(model.rows.length, listCap);
		const windowed = listRows < model.rows.length;
		const [start, end] = centeredWindow(model.rows.length, selected, windowed ? Math.max(1, listRows - 1) : listRows);
		const lines = [...header];
		for (let index = start; index < end; index += 1) {
			const row = model.rows[index];
			if (row !== undefined)
				lines.push(...collectiveRowLines(theme, row, { focused: index === selected, width: safeWidth }));
		}
		if (windowed)
			lines.push(positionRow(theme, { start: start + 1, end, total: model.rows.length, unit: "collectives" }, safeWidth));
		if (detail.length === 0) return remember(lines);
		const room = Number.isFinite(budget) ? Math.max(2, budget - (lines.length - header.length)) : detail.length;
		this.detailPage = Math.max(1, room - 1);
		this.detailTop = Math.max(0, Math.min(this.detailTop, detail.length - room));
		const shown = detail.slice(this.detailTop, this.detailTop + room);
		if (detail.length > room) {
			shown[shown.length - 1] = positionRow(
				theme,
				{
					start: this.detailTop + 1,
					end: this.detailTop + room - 1,
					total: detail.length,
					unit: "detail rows",
					keys: ["PgUp/PgDn"],
				},
				safeWidth,
			);
		}
		return remember([...lines, ...shown]);
	}

	footerHint(innerWidth: number): string {
		const view = {
			count: this.model?.rows.length ?? 0,
			detailOpen: this.detailOpen,
			canSwapToRuns: this.deps.onFleetRuns !== undefined,
		};
		return buildResponsiveHint(collectivesHintEntries(view), collectivesEscapeEntry(view))(innerWidth);
	}

	handleInput(data: string): void {
		if (isKeyRelease(data)) return;
		if (matchesKey(data, "escape")) {
			if (this.detailOpen) {
				this.detailOpen = false;
				this.deps.requestRender();
			} else this.deps.onClose();
			return;
		}
		if (matchesKey(data, "f") && this.deps.onFleetRuns !== undefined) {
			this.deps.onFleetRuns();
			return;
		}
		if (matchesKey(data, "up") || matchesKey(data, "k")) this.select(-1);
		else if (matchesKey(data, "down") || matchesKey(data, "j")) this.select(1);
		else if (matchesKey(data, "enter") || matchesKey(data, "tab")) {
			if (this.selectedKey === null) return;
			this.detailOpen = !this.detailOpen;
			this.detailTop = 0;
		} else if (this.detailOpen && (matchesKey(data, "pageUp") || matchesKey(data, "pageDown"))) {
			this.detailTop = Math.max(0, this.detailTop + (matchesKey(data, "pageUp") ? -1 : 1) * this.detailPage);
		} else return;
		this.deps.requestRender();
	}

	invalidate(): void {
		this.renderMemo = null;
	}
}

function defaultFollow(deps: CollectivesOverlayDeps, sessionId: string, onUpdate: () => void): CollectivesViewFollower {
	const root = join(deps.stateDir, "agentives");
	const service = createCollectivesViewService(deps.bus === undefined ? { root } : { hub: deps.bus, root });
	const scope = resolveSessionCollectivesScope(deps.stateDir, sessionId);
	return createCollectivesViewFollower(service, scope, { coalesceMs: COLLECTIVES_VIEW_COALESCE_MS, onUpdate });
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function openCollectivesOverlay(tui: TUI, deps: CollectivesOverlayDeps): OverlayHandle {
	const body = new CollectivesBody(deps);
	const setTimer = deps.setInterval ?? ((fn: () => void, ms: number) => setInterval(fn, ms));
	const clearTimer = deps.clearInterval ?? ((handle: unknown) => clearInterval(handle as NodeJS.Timeout));
	let follower: CollectivesViewFollower | null = null;
	let timer: unknown;
	let closed = false;
	const refresh = (): void => {
		if (closed || follower === null) return;
		body.update(collectivesModel(follower.snapshot()));
		deps.requestRender();
	};
	const sessionId = deps.sessionId;
	if (sessionId === null) body.fail("This session has no ledger yet, so it has no collectives to show.");
	else {
		try {
			follower = (deps.follow ?? ((onUpdate) => defaultFollow(deps, sessionId, onUpdate)))(refresh);
			body.update(collectivesModel(follower.snapshot()));
			timer = setTimer(() => {
				if (closed) return;
				try {
					follower?.pull();
				} catch (error) {
					body.fail(`The collectives ledger could not be read: ${errorText(error)}.`);
					deps.requestRender();
				}
			}, COLLECTIVES_POLL_MS);
			(timer as { unref?: () => void } | undefined)?.unref?.();
		} catch (error) {
			body.fail(`The collectives ledger could not be read: ${errorText(error)}.`);
		}
	}
	const handle = showPancodeOverlayFrame(tui, body, {
		anchor: "center",
		width: deps.width,
		markerId: "collectives",
		title: "Collectives",
		footerHint: (innerWidth) => body.footerHint(innerWidth),
	});
	return {
		...handle,
		hide: () => {
			if (closed) return;
			closed = true;
			if (timer !== undefined) clearTimer(timer);
			timer = undefined;
			follower?.stop();
			follower = null;
			handle.hide();
		},
	};
}
