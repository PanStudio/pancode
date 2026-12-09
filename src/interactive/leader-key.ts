// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { mapGreekKeyLetter } from "../core/terminal-keys.js";
import { decodePrintableKey, isKeyRelease, isKeyRepeat, type Keybinding, matchesKey } from "../engine/tui.js";

/**
 * A leader entry is a keybinding, or an entry the host adds for something
 * that is not one, such as an extension workspace's keys, which runs itself.
 */
export type LeaderTarget =
	| {
			key: string;
			/** More suffixes for the same row; the menu lists the row once under `key`. */
			aliases?: ReadonlyArray<string>;
			id: Keybinding;
			label?: string;
			disabledReason?: string;
			run?: undefined;
	  }
	| { key: string; aliases?: undefined; id?: undefined; label: string; disabledReason?: string; run: () => void };
export type LeaderKeyState = { status: "idle" } | { status: "pending"; selected: number; notice?: string };
const IDLE_LEADER_STATE: LeaderKeyState = { status: "idle" };
interface LeaderKeyRouteDeps {
	matchesLeader(data: string): boolean;
	leaderTargets: ReadonlyArray<LeaderTarget>;
	dispatchAction(id: Keybinding): boolean;
	isRelease?: (data: string) => boolean;
	/** Rows the menu shows, so PgUp and PgDn move by what is on screen. */
	pageSize?: number;
}
interface LeaderKeyRouteResult {
	state: LeaderKeyState;
	consumed: boolean;
}

function routeLeaderKey(data: string, state: LeaderKeyState, deps: LeaderKeyRouteDeps): LeaderKeyRouteResult {
	if (isKeyRelease(data)) return { state, consumed: state.status === "pending" };
	if (matchesKey(data, "ctrl+c")) return { state: IDLE_LEADER_STATE, consumed: state.status === "pending" };
	if (state.status === "idle") {
		return deps.matchesLeader(data) && !isKeyRepeat(data)
			? { state: { status: "pending", selected: 0 }, consumed: true }
			: { state, consumed: false };
	}
	if (isKeyRepeat(data) && !matchesKey(data, "up") && !matchesKey(data, "down")) return { state, consumed: true };
	if (matchesKey(data, "escape") || deps.matchesLeader(data)) return { state: IDLE_LEADER_STATE, consumed: true };
	const count = deps.leaderTargets.length;
	if (matchesKey(data, "up") || matchesKey(data, "down")) {
		const delta = matchesKey(data, "up") ? -1 : 1;
		return {
			state: { status: "pending", selected: count ? (state.selected + delta + count) % count : 0 },
			consumed: true,
		};
	}
	// Home and End run the fullscreen top and bottom entries when those are listed; otherwise they select an end.
	const paging = (["pageUp", "pageDown", "home", "end"] as const).find(
		(name) => matchesKey(data, name) && !deps.leaderTargets.some((entry) => entry.key === name),
	);
	if (paging && count > 0) {
		const page = Math.max(1, deps.pageSize ?? 10);
		const selected =
			paging === "home"
				? 0
				: paging === "end"
					? count - 1
					: Math.max(0, Math.min(count - 1, state.selected + (paging === "pageUp" ? -page : page)));
		return { state: { status: "pending", selected }, consumed: true };
	}
	const rawKey = data.includes("\x1b[200~")
		? null
		: (decodePrintableKey(data) ?? (data.length === 1 ? data : undefined))?.toLowerCase();
	const mappedKey = rawKey ? mapGreekKeyLetter(rawKey) : null;
	const findTarget = (key: string | null | undefined) =>
		deps.leaderTargets.find(
			(entry) =>
				entry.key &&
				(entry.key === key ||
					(key != null && entry.aliases?.includes(key) === true) ||
					(entry.key === "home" && matchesKey(data, "home")) ||
					(entry.key === "end" && matchesKey(data, "end"))),
		);
	const target = matchesKey(data, "enter")
		? deps.leaderTargets[state.selected]
		: (findTarget(rawKey) ?? (mappedKey ? findTarget(mappedKey) : undefined));
	if (!target) return { state: { ...state, notice: "No action for this key" }, consumed: true };
	if (target.disabledReason) return { state: { ...state, notice: target.disabledReason }, consumed: true };
	if (target.run) target.run();
	else deps.dispatchAction(target.id);
	return { state: IDLE_LEADER_STATE, consumed: true };
}

export interface LeaderKeyControllerDeps {
	matchesLeader(data: string): boolean;
	leaderTargets(): ReadonlyArray<LeaderTarget>;
	dispatchAction(id: Keybinding): boolean;
	isRelease: (data: string) => boolean;
	pageSize?: () => number;
	onStateChange?: (pending: boolean) => void;
	onMenuChange?: (state: LeaderKeyState, targets: ReadonlyArray<LeaderTarget>) => void;
}
export interface LeaderKeyController {
	isPending(): boolean;
	route(data: string): boolean;
	reset(): void;
	dispose(): void;
}
export function createLeaderKeyController(deps: LeaderKeyControllerDeps): LeaderKeyController {
	let state: LeaderKeyState = IDLE_LEADER_STATE;
	const setState = (next: LeaderKeyState): void => {
		const changed = state.status !== next.status;
		state = next;
		deps.onMenuChange?.(state, deps.leaderTargets());
		if (changed) deps.onStateChange?.(state.status === "pending");
	};
	return {
		isPending: () => state.status === "pending",
		route(data) {
			const { pageSize, ...rest } = deps;
			const result = routeLeaderKey(data, state, {
				...rest,
				leaderTargets: deps.leaderTargets(),
				...(pageSize ? { pageSize: pageSize() } : {}),
			});
			if (result.state !== state) setState(result.state);
			return result.consumed;
		},
		reset: () => setState(IDLE_LEADER_STATE),
		dispose: () => setState(IDLE_LEADER_STATE),
	};
}
