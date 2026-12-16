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

function routeMenuKey(
	data: string,
	state: Extract<LeaderKeyState, { status: "pending" }>,
	targets: readonly LeaderTarget[],
	deps: LeaderKeyControllerDeps,
): LeaderKeyState {
	const count = targets.length;
	if (matchesKey(data, "up") || matchesKey(data, "down")) {
		const delta = matchesKey(data, "up") ? -1 : 1;
		return { status: "pending", selected: count ? (state.selected + delta + count) % count : 0 };
	}
	// Home and End run the fullscreen top and bottom entries when those are listed; otherwise they select an end.
	const paging = (["pageUp", "pageDown", "home", "end"] as const).find(
		(name) => matchesKey(data, name) && !targets.some((entry) => entry.key === name),
	);
	if (paging && count > 0) {
		const page = Math.max(1, deps.pageSize?.(count) ?? 10);
		const selected =
			paging === "home"
				? 0
				: paging === "end"
					? count - 1
					: Math.max(0, Math.min(count - 1, state.selected + (paging === "pageUp" ? -page : page)));
		return { status: "pending", selected };
	}
	const rawKey = data.includes("\x1b[200~")
		? null
		: (decodePrintableKey(data) ?? (data.length === 1 ? data : undefined))?.toLowerCase();
	const mappedKey = rawKey ? mapGreekKeyLetter(rawKey) : null;
	const findTarget = (key: string | null | undefined) =>
		targets.find(
			(entry) =>
				entry.key &&
				(entry.key === key ||
					(key != null && entry.aliases?.includes(key) === true) ||
					(entry.key === "home" && matchesKey(data, "home")) ||
					(entry.key === "end" && matchesKey(data, "end"))),
		);
	const target = matchesKey(data, "enter")
		? targets[state.selected]
		: (findTarget(rawKey) ?? (mappedKey ? findTarget(mappedKey) : undefined));
	if (!target) return { ...state, notice: "No action for this key" };
	if (target.disabledReason) return { ...state, notice: target.disabledReason };
	if (target.run) target.run();
	else deps.dispatchAction(target.id);
	return IDLE_LEADER_STATE;
}

interface LeaderKeyControllerDeps {
	matchesLeader(data: string): boolean;
	leaderTargets(): ReadonlyArray<LeaderTarget>;
	dispatchAction(id: Keybinding): boolean;
	pageSize?: (count: number) => number;
	onStateChange?: (pending: boolean) => void;
	onMenuChange?: (state: LeaderKeyState, targets: ReadonlyArray<LeaderTarget>) => void;
}
export interface LeaderKeyController {
	isPending(): boolean;
	route(data: string): boolean;
	select(index: number): boolean;
	reset(): void;
	dispose(): void;
}
export function createLeaderKeyController(deps: LeaderKeyControllerDeps): LeaderKeyController {
	let state: LeaderKeyState = IDLE_LEADER_STATE;
	const setState = (next: LeaderKeyState, targets: readonly LeaderTarget[] = []): void => {
		const changed = state.status !== next.status;
		state = next;
		deps.onMenuChange?.(state, state.status === "idle" ? [] : targets);
		if (changed) deps.onStateChange?.(state.status === "pending");
	};
	return {
		isPending: () => state.status === "pending",
		route(data) {
			if (isKeyRelease(data)) return state.status === "pending";
			if (state.status === "idle") {
				if (!deps.matchesLeader(data) || isKeyRepeat(data) || matchesKey(data, "ctrl+c")) return false;
				setState({ status: "pending", selected: 0 }, deps.leaderTargets());
			} else if (matchesKey(data, "ctrl+c")) setState(IDLE_LEADER_STATE);
			else if (isKeyRepeat(data) && !matchesKey(data, "up") && !matchesKey(data, "down")) return true;
			else if (matchesKey(data, "escape") || deps.matchesLeader(data)) setState(IDLE_LEADER_STATE);
			else {
				const targets = deps.leaderTargets();
				setState(routeMenuKey(data, state, targets, deps), targets);
			}
			return true;
		},
		select(index) {
			if (state.status !== "pending" || !Number.isFinite(index)) return false;
			const targets = deps.leaderTargets();
			if (targets.length === 0) return false;
			const clamped = Math.max(0, Math.min(targets.length - 1, Math.trunc(index)));
			if (clamped === state.selected) return false;
			setState({ status: "pending", selected: clamped }, targets);
			return true;
		},
		reset: () => setState(IDLE_LEADER_STATE),
		dispose: () => setState(IDLE_LEADER_STATE),
	};
}
