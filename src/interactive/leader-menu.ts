// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { tierPolicy } from "../core/presentation-tier.js";
import { asciiOnly } from "../core/terminal-preferences.js";
import {
	type Component,
	type Keybinding,
	MouseRegion,
	type OverlayHandle,
	type TUI,
	type TuiMouseEvent,
	truncateToWidth,
	visibleWidth,
} from "../engine/tui.js";
import { dockGrowthRows } from "./dock.js";
import type { LeaderKeyState, LeaderTarget } from "./leader-key.js";
import {
	buildResponsiveHint,
	centeredWindow,
	selectionLabel,
	selectionMark,
	showPancodeOverlayFrame,
} from "./overlay-frame.js";
import { GLYPH, padAnsi, pancodeTheme, positionRow } from "./theme/index.js";

/** Rows the menu shows: every entry when the dock can grow to hold them. */
export function leaderMenuRows(tui: TUI, entries: number): number {
	return Math.max(1, Math.min(entries, dockGrowthRows(tui) - 2));
}

/** Noncapturing presentation: controller retains the underlying cancellation owner. */
export function createLeaderMenu(
	tui: TUI,
	scope: () => string,
	keyLabel: (id: Keybinding) => string,
	onSelect?: (target: LeaderTarget) => void,
	onNavigate?: (selected: number) => void,
) {
	let handle: OverlayHandle | null = null;
	let state: LeaderKeyState = { status: "idle" };
	let targets: ReadonlyArray<LeaderTarget> = [];
	let renderedRowTargets: ReadonlyArray<LeaderTarget | undefined> = [];
	let prevHit: readonly [number, number] | null = null;
	let nextHit: readonly [number, number] | null = null;
	let positionRowY = -1;
	let windowStart = 0;
	let windowEnd = 0;
	let windowShownCount = 0;
	const inner: Component = {
		render(width) {
			if (state.status === "idle") {
				renderedRowTargets = [];
				prevHit = null;
				nextHit = null;
				positionRowY = -1;
				windowStart = 0;
				windowEnd = 0;
				windowShownCount = 0;
				return [];
			}
			const selected = state.selected;
			const count = leaderMenuRows(tui, targets.length);
			const [start, end] = centeredWindow(targets.length, selected, count);
			const theme = pancodeTheme();
			// Compact lists the actions; standard and detailed add how the menu works and each action's aside.
			const described = tierPolicy().listDescriptions === "all";
			// The action, then its direct shortcut at the row's right edge — or the leader chord (`Ctrl+G Y`)
			// when no direct shortcut exists. A row too narrow for both drops the shortcut before it cuts the
			// action, because the letter already runs the action from here.
			const primaryLeader = (keyLabel("pancode.leader").split(" / ")[0] ?? "").trim();
			const bindings = targets.map((entry) => {
				const direct = entry.id === undefined ? "" : keyLabel(entry.id);
				if (direct.length > 0) return direct;
				if (primaryLeader.length > 0 && entry.key.length > 0) return `${primaryLeader} ${entry.key.toUpperCase()}`;
				return "";
			});
			const bindingWidth = Math.max(0, ...bindings.map((binding) => visibleWidth(binding)));
			const reasonOf = (entry: LeaderTarget): string =>
				entry.disabledReason ? ` (${entry.disabledReason.charAt(0).toLowerCase()}${entry.disabledReason.slice(1)})` : "";
			// A trailing aside (`(twice quickly closes)`) is the row's description; a disabled reason is its state.
			const briefOf = (entry: LeaderTarget): string => (entry.label ?? entry.id ?? "").replace(/ \([^()]*\)$/u, "");
			const nameOf = (entry: LeaderTarget): string =>
				described || entry.disabledReason ? (entry.label ?? entry.id ?? "") : briefOf(entry);
			const labelOf = (entry: LeaderTarget): string => `${nameOf(entry)}${reasonOf(entry)}`;
			// Shortcuts sit in one column beside the longest action when the menu is wide enough for that.
			const widest = Math.max(1, ...targets.map((entry) => visibleWidth(labelOf(entry))));
			const aligned = width - 5 >= widest + 2 + bindingWidth ? widest : null;
			const sep = ` ${GLYPH.sep} `;
			const header = !described
				? scope()
				: width >= 66
					? `${scope()}${sep}press a letter to run its action${sep}/help lists commands`
					: width >= 44
						? `${scope()}${sep}press a letter to run its action`
						: "Press a letter to run its action";
			const shown = targets.slice(start, end);
			renderedRowTargets = [undefined, ...shown, undefined];
			positionRowY = shown.length + 1;
			windowStart = start;
			windowEnd = end;
			windowShownCount = shown.length;
			prevHit = null;
			nextHit = null;
			let footerLine: string;
			if (targets.length === 0) {
				footerLine = "No actions in this scope";
			} else if (shown.length < targets.length) {
				const prevLabel = asciiOnly() ? "< Prev" : "‹ Prev";
				const nextLabel = asciiOnly() ? "Next >" : "Next ›";
				const prevText = theme.fg(start > 0 ? "keyboardHint" : "annotation", prevLabel);
				const nextText = theme.fg(end < targets.length ? "keyboardHint" : "annotation", nextLabel);
				const prevW = visibleWidth(prevText);
				const nextW = visibleWidth(nextText);
				const fullRange = positionRow(theme, { start: start + 1, end, total: targets.length, unit: "actions" }, width);
				const shortRange = theme.fg("annotation", `${start + 1}${GLYPH.range}${end}/${targets.length}`);
				const sepW = visibleWidth(sep);
				const range = visibleWidth(fullRange) + sepW + prevW + 1 + nextW <= width ? fullRange : shortRange;
				const rangeW = visibleWidth(range);
				const ctrlGap = rangeW + sepW + prevW + 2 + nextW <= width ? 2 : 1;
				const prevStartX = rangeW + sepW;
				const prevEndX = prevStartX + prevW;
				const nextStartX = prevEndX + ctrlGap;
				const nextEndX = nextStartX + nextW;
				if (prevEndX <= width) prevHit = [prevStartX, prevEndX];
				if (nextEndX <= width) nextHit = [nextStartX, nextEndX];
				footerLine = `${range}${sep}${prevText}${" ".repeat(ctrlGap)}${nextText}`;
			} else {
				footerLine = `${targets.length} ${targets.length === 1 ? "action" : "actions"}`;
			}
			if (state.notice) footerLine = `${footerLine}${sep}${state.notice}`;
			return [
				theme.fg("annotation", header),
				...shown.map((entry, index) => {
					const focused = start + index === selected;
					const whole = nameOf(entry);
					const binding = bindings[start + index] ?? "";
					// A trailing aside gives way before the shortcut does; /help keeps it.
					const brief = briefOf(entry);
					const label =
						!entry.disabledReason &&
						binding.length > 0 &&
						visibleWidth(whole) + 2 + visibleWidth(binding) > width - 5 &&
						brief !== whole
							? brief
							: whole;
					const reason = entry.disabledReason ? theme.fg("annotation", reasonOf(entry)) : "";
					// The selection rule: cursor and label in accent, nothing else recolored.
					// An unbound key is a blank, because `·` is the internal-run mark in a
					// board's first column and this is a first column.
					const mark = selectionMark(focused);
					const room = Math.max(1, width - 5);
					const fullName = `${selectionLabel(focused, label)}${reason}`;
					const fits = binding.length > 0 && visibleWidth(`${label}${reasonOf(entry)}`) + 2 + visibleWidth(binding) <= room;
					if (!fits)
						return `${mark} ${entry.key || " "}  ${truncateToWidth(fullName, room, GLYPH.ellipsis)}`.replace(/ +$/u, "");
					const nameWidth = aligned ?? room - visibleWidth(binding) - 2;
					return `${mark} ${entry.key || " "}  ${padAnsi(fullName, nameWidth)}  ${theme.fg("annotation", binding)}`;
				}),
				footerLine,
			].map((line) => truncateToWidth(line, width, GLYPH.ellipsis));
		},
		invalidate() {},
	};
	const component = new MouseRegion(inner, (event: TuiMouseEvent) => {
		if (event.shift || event.ctrl || event.alt) return undefined;
		if (event.type === "wheel") {
			if (state.status !== "pending" || targets.length === 0) return undefined;
			const rawDelta = event.wheelDelta ?? 0;
			if (rawDelta === 0) return { handled: true, render: false };
			const nextSelected = Math.max(0, Math.min(targets.length - 1, state.selected + (rawDelta < 0 ? -1 : 1)));
			const moved = nextSelected !== state.selected;
			if (moved) onNavigate?.(nextSelected);
			return { handled: true, render: moved };
		}
		if (event.button !== "left") return undefined;
		if (event.y === positionRowY) {
			if (prevHit !== null && event.x >= prevHit[0] && event.x < prevHit[1] && windowStart > 0) {
				if (event.type !== "press") return { handled: true, render: false };
				const prevStart = Math.max(0, windowStart - windowShownCount);
				const targetIndex = prevStart === 0 ? 0 : prevStart + Math.floor(windowShownCount / 2);
				onNavigate?.(targetIndex);
				return { handled: true, render: true };
			}
			if (nextHit !== null && event.x >= nextHit[0] && event.x < nextHit[1] && windowEnd < targets.length) {
				if (event.type !== "press") return { handled: true, render: false };
				const nextStart = Math.min(targets.length - windowShownCount, windowEnd);
				const targetIndex =
					nextStart === targets.length - windowShownCount
						? targets.length - 1
						: nextStart + Math.floor(windowShownCount / 2);
				onNavigate?.(targetIndex);
				return { handled: true, render: true };
			}
			return { handled: true, render: false };
		}
		const hit = renderedRowTargets[event.y];
		if (hit === undefined) return undefined;
		if (event.type !== "press") return { handled: true, render: false };
		if (hit.disabledReason !== undefined) return { handled: true, render: false };
		onSelect?.(hit);
		return { handled: true, render: true };
	});
	return (next: LeaderKeyState, entries: ReadonlyArray<LeaderTarget>): void => {
		state = next;
		targets = entries;
		if (state.status === "idle") {
			renderedRowTargets = [];
			prevHit = null;
			nextHit = null;
			positionRowY = -1;
			handle?.hide();
			handle = null;
		} else if (!handle)
			handle = showPancodeOverlayFrame(tui, component, {
				title: "Actions",
				markerId: "keyboard-actions",
				nonCapturing: true,
				size: "small",
				adaptiveHeight: true,
				footerHint: buildResponsiveHint(
					[
						{ key: `${GLYPH.up}${GLYPH.down}`, verb: "select", critical: true },
						{ key: "Enter", verb: "run" },
						// Ctrl+C closes it too, as it does every menu; one way out keeps the rail short and unambiguous.
						{ key: `${keyLabel("pancode.leader")}/Esc`, verb: "close", critical: true },
					],
					null,
				),
			});
		tui.requestRender();
	};
}
