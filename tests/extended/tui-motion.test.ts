// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { doesNotMatch, match, notStrictEqual, ok, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import { reportTerminalColors } from "../../src/core/terminal-background.js";
import type { ContextLedger } from "../../src/domains/session/context-ledger.js";
import { stripTerminalSequences } from "../../src/engine/tui.js";
import { isReceiptSettling, renderTurnUsageLine } from "../../src/interactive/chat-turn-receipt.js";
import { buildSegmentedContextBar } from "../../src/interactive/context-bar.js";
import { renderContextMeterBar } from "../../src/interactive/context-meter.js";
import { islandFrame } from "../../src/interactive/decision-island.js";
import { createCanvasSpring, type DockEntry } from "../../src/interactive/dock.js";
import {
	continuousMotionAllowed,
	createMotionClock,
	easePancode,
	MOTION_BASE_MS,
	stepSpring,
	tuiMotionAllowed,
} from "../../src/interactive/motion.js";
import {
	createPancodeTheme,
	paintBrandShimmer,
	paintRailSweep,
	paintRoleTransition,
	paintWelcomeSweep,
} from "../../src/interactive/theme/index.js";
import { WELCOME_WORDMARK } from "../../src/interactive/welcome-art.js";

const CLEAN_MOTION_ENV: Record<string, string | undefined> = {
	PANCODE_REDUCE_MOTION: undefined,
	PANCODE_SCREEN_READER: undefined,
	PANCODE_ASCII: undefined,
	NO_COLOR: undefined,
	SSH_CONNECTION: undefined,
	SSH_TTY: undefined,
	SSH_CLIENT: undefined,
};

function withEnv(overrides: Record<string, string | undefined>, fn: () => void): void {
	const saved = new Map<string, string | undefined>();
	for (const [key, value] of Object.entries(overrides)) {
		saved.set(key, process.env[key]);
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	try {
		fn();
	} finally {
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

test("MotionClock arms lazily, emits zero frames when idle, and pauses continuous tasks on blur", () => {
	let nowMs = 0;
	let renders = 0;
	const scheduled: Array<{ id: number; at: number; cb: () => void; cleared: boolean; unref(): void }> = [];
	let nextId = 1;
	const clock = createMotionClock({
		requestRender: () => {
			renders += 1;
		},
		now: () => nowMs,
		setTimeout: (cb, delayMs) => {
			const entry = { id: nextId++, at: nowMs + delayMs, cb, cleared: false, unref() {} };
			scheduled.push(entry);
			return entry;
		},
		clearTimeout: (handle) => {
			(handle as { cleared: boolean }).cleared = true;
		},
	});
	const activeTimers = () => scheduled.filter((entry) => !entry.cleared);
	strictEqual(clock.activeCount(), 0);
	strictEqual(activeTimers().length, 0);

	// One-shot task ticks twice and clears its timer on completion.
	let ticks = 0;
	clock.start("oneshot", {
		intervalMs: 16,
		kind: "oneshot",
		onTick: () => {
			ticks += 1;
			return ticks < 2;
		},
	});
	strictEqual(clock.activeCount(), 1);
	strictEqual(activeTimers().length, 1);

	const fireNext = (): void => {
		const due = activeTimers().sort((a, b) => a.at - b.at)[0];
		ok(due);
		due.cleared = true;
		nowMs = due.at;
		due.cb();
	};
	fireNext();
	strictEqual(renders, 1);
	fireNext();
	strictEqual(renders, 2);
	strictEqual(clock.activeCount(), 0);
	strictEqual(activeTimers().length, 0, "idle clock holds zero armed timers");

	// Continuous task pauses on focus-out and resumes on focus-in.
	let contTicks = 0;
	clock.start("shimmer", {
		intervalMs: 50,
		kind: "continuous",
		onTick: () => {
			contTicks += 1;
			return true;
		},
	});
	strictEqual(activeTimers().length, 1);
	clock.setFocused(false);
	strictEqual(activeTimers().length, 0, "blurred clock stops continuous timers");
	clock.setFocused(true);
	strictEqual(activeTimers().length, 1);
	fireNext();
	strictEqual(contTicks, 1);

	clock.dispose();
	strictEqual(clock.activeCount(), 0);
	strictEqual(activeTimers().length, 0);
});

test("easePancode and stepSpring follow monotonic boundaries and settle cleanly", () => {
	strictEqual(easePancode(0), 0);
	strictEqual(easePancode(1), 1);
	ok(easePancode(0.5) > 0.5 && easePancode(0.5) < 1);
	const spring = { value: 3, velocity: 0 };
	let steps = 0;
	while (stepSpring(spring, 24, 1 / 60, 0.22) && steps < 60) steps += 1;
	strictEqual(spring.value, 24);
	strictEqual(spring.velocity, 0);
	ok(steps > 5 && steps < 35, `settled in ${steps} steps`);
	strictEqual(continuousMotionAllowed({ SSH_CONNECTION: "1.2.3.4 22 5.6.7.8 50000" }), false);
	strictEqual(continuousMotionAllowed({ SSH_TTY: "/dev/pts/1" }), false);
	strictEqual(continuousMotionAllowed({ SSH_CLIENT: "1.2.3.4 50000 22" }), false);
	strictEqual(continuousMotionAllowed({ PANCODE_REDUCE_MOTION: "1" }), false);
	strictEqual(continuousMotionAllowed({ NO_COLOR: "1" }), false);
	strictEqual(tuiMotionAllowed({ SSH_CONNECTION: "1.2.3.4 22 5.6.7.8 50000" }), false);
	strictEqual(tuiMotionAllowed({ SSH_TTY: "/dev/pts/1" }), false);
	strictEqual(tuiMotionAllowed({ SSH_CLIENT: "1.2.3.4 50000 22" }), false);
	strictEqual(tuiMotionAllowed({ PANCODE_REDUCE_MOTION: "1" }), false);
	strictEqual(tuiMotionAllowed({ NO_COLOR: "1" }), false);
});

test("OKLCH shimmer, role transitions, rail sweep and welcome sweep honor dark/light and static fallbacks", () => {
	const esc = String.fromCharCode(27);
	const truecolorFg = new RegExp(`${esc}\\[38;2;\\d+;\\d+;\\d+m`, "u");
	const boldSgr = new RegExp(`${esc}\\[1m`, "u");
	withEnv(CLEAN_MOTION_ENV, () => {
		for (const bg of ["dark", "light"] as const) {
			const theme = createPancodeTheme({ background: bg, truecolor: true, color: true });
			const shimmer = paintBrandShimmer(theme, "thinking", 0.45, "fieldValue");
			strictEqual(stripTerminalSequences(shimmer), "thinking");
			match(shimmer, truecolorFg);
			// Carbon MUST #2: constant font weight, never toggling bold per character.
			doesNotMatch(shimmer, boldSgr);

			// RTL guard falls back cleanly without breaking shaping.
			const rtl = paintBrandShimmer(theme, "مرحبا", 0.5, "fieldValue");
			strictEqual(rtl, theme.fg("fieldValue", "مرحبا"));

			const mid = paintRoleTransition(theme, "✓", "wordmark", "success", 0.5);
			strictEqual(stripTerminalSequences(mid), "✓");
			match(mid, truecolorFg);

			const rail = paintRailSweep(theme, 20, 0, 60, {
				fromRole: "composerRail",
				toRole: "attentionRail",
				toneProgress: 0.5,
				sweepPhase: 0.3,
			});
			strictEqual(stripTerminalSequences(rail), "━".repeat(20));

			const swept = paintWelcomeSweep(theme, WELCOME_WORDMARK, 0.45, false);
			ok(swept !== null && swept.length === WELCOME_WORDMARK.length);
			strictEqual(paintWelcomeSweep(theme, WELCOME_WORDMARK, 1, false), null);
		}

		// Depth 16, depth none, and unknown ground (null background) fall back to static roles.
		for (const opts of [
			{ depth: "16" as const, background: "dark" as const },
			{ depth: "none" as const, background: "dark" as const },
			{ truecolor: true, background: null },
		]) {
			const fallback = createPancodeTheme(opts);
			strictEqual(paintBrandShimmer(fallback, "thinking", 0.5, "fieldValue"), fallback.fg("fieldValue", "thinking"));
			strictEqual(paintRoleTransition(fallback, "✗", "wordmark", "error", 0.05), fallback.style("error", "✗", {}));
			strictEqual(
				paintRailSweep(fallback, 8, 0, 20, {
					fromRole: "composerRail",
					toRole: "attentionRail",
					toneProgress: 0.05,
					sweepPhase: 0.2,
				}),
				fallback.style("attentionRail", "━".repeat(8), { bold: true }),
			);
			strictEqual(paintRoleTransition(fallback, "✓", "wordmark", "success", 0.5), fallback.style("success", "✓"));
			if (opts.depth !== undefined) strictEqual(paintWelcomeSweep(fallback, WELCOME_WORDMARK, 0.5, false), null);
		}
	});

	// Reduced motion and NO_COLOR disable all motion painters.
	withEnv({ PANCODE_REDUCE_MOTION: "1" }, () => {
		const theme = createPancodeTheme({ background: "dark", truecolor: true, color: true });
		strictEqual(paintBrandShimmer(theme, "thinking", 0.5, "fieldValue"), theme.fg("fieldValue", "thinking"));
		strictEqual(paintWelcomeSweep(theme, WELCOME_WORDMARK, 0.5, false), null);
	});
});

test("1/8-block context meters preserve categorical segments and reserve, and Option B timer drains in half-cells", () => {
	const theme = createPancodeTheme({ background: "dark", truecolor: true, color: true });
	const ledger = {
		contextWindow: 100_000,
		meter: [
			{ category: "system", tokens: 10_000, percent: 10 },
			{ category: "messages", tokens: 45_000, percent: 45 },
			{ category: "reserve", tokens: 20_000, percent: 20 },
			{ category: "free", tokens: 25_000, percent: 25 },
		],
	} as unknown as ContextLedger;
	const bar = renderContextMeterBar(ledger, 10, theme);
	const plainBar = stripTerminalSequences(bar);
	strictEqual(plainBar.length, 10);
	ok(plainBar.includes("▒"), `reserve glyph kept: ${plainBar}`);
	ok(plainBar.includes("▍") || plainBar.includes("▌"), `1/8-block frontier present: ${plainBar}`);

	// Segmented bar keeps severity off the cells even at 96%.
	const high = buildSegmentedContextBar(
		theme,
		6,
		100_000,
		{ systemPromptTokens: 10_000, toolSchemaTokens: 10_000, messageTokens: 76_000, pendingUserTokens: 0 },
		true,
	);
	strictEqual(stripTerminalSequences(high), "█████▊  96.0% ");

	// Option B countdown emits half-rule `╸` on fractional cells and freezes on held.
	withEnv(CLEAN_MOTION_ENV, () => {
		const rows = islandFrame(
			theme,
			["Decision body"],
			40,
			{ remainingMs: 29_900, held: false, windowMs: 60_000, outcome: "denies" },
			null,
		);
		const edge = stripTerminalSequences(rows.at(-1) ?? "");
		match(edge, /^╰━+╸?─* 0:30 · denies ─╯$/u);
		const heldRows = islandFrame(
			theme,
			["Decision body"],
			40,
			{ remainingMs: 15_000, held: true, windowMs: 60_000, outcome: "denies" },
			null,
		);
		match(stripTerminalSequences(heldRows.at(-1) ?? ""), /held · 0:15/u);
	});
});

test("live turn receipt settles over 220 ms on the glyph only using exact GLYPH vocabulary", () => {
	withEnv(CLEAN_MOTION_ENV, () => {
		reportTerminalColors({ background: [14, 17, 19] });
		const liveUsage = { outcome: "Partly done", endedAtMs: 10_000 };
		strictEqual(isReceiptSettling(liveUsage, 10_050), true);
		strictEqual(isReceiptSettling(liveUsage, 10_000 + MOTION_BASE_MS), false);
		strictEqual(isReceiptSettling({ ...liveUsage, replayed: true }, 10_050), false);
		const settledLine = renderTurnUsageLine(liveUsage, 80, "outcome", 10_500)[0] ?? "";
		const plain = stripTerminalSequences(settledLine);
		// Carbon MUST #6: Partly done uses `!`, never `◐`.
		match(plain, /^! Partly\sdone/u);
		doesNotMatch(plain, /◐/u);
		const settlingLine = renderTurnUsageLine(liveUsage, 80, "outcome", 10_080)[0] ?? "";
		strictEqual(stripTerminalSequences(settlingLine), plain);
		if (createPancodeTheme({ background: "dark" }).truecolor) notStrictEqual(settlingLine, settledLine);
	});
});

test("CanvasSpringController springs full-canvas pages in fullscreen only and snaps in 1 frame in regular mode", () => {
	let nowMs = 0;
	const timers: Array<{ at: number; cb: () => void; cleared: boolean; unref(): void }> = [];
	const makeClock = () =>
		createMotionClock({
			requestRender: () => {},
			now: () => nowMs,
			setTimeout: (cb, delayMs) => {
				const handle = { at: nowMs + delayMs, cb, cleared: false, unref() {} };
				timers.push(handle);
				return handle;
			},
			clearTimeout: (handle) => {
				(handle as { cleared: boolean }).cleared = true;
			},
		});
	const entry = { canvas: true } as unknown as DockEntry;
	const snapshot = {
		topRail: "━ Interview ━",
		body: Array.from({ length: 20 }, (_, i) => `row ${i + 1}`),
		bottomRail: "━ Enter · Esc ━",
		width: 80,
	};

	// Regular mode: 1-frame snap on both expand and collapse, zero timers armed.
	const regClock = makeClock();
	const regSpring = createCanvasSpring({ isFullscreen: false, clock: regClock, enabled: () => true });
	strictEqual(regSpring.openRows(entry, 20, 1), 20);
	regSpring.captureFrame(entry, snapshot);
	strictEqual(regSpring.closingLines(80, 1), null);
	strictEqual(regClock.activeCount(), 0);

	// Fullscreen mode: springs smoothly open, springs smoothly closed, and cancels immediately on keypress.
	const fsClock = makeClock();
	const fsSpring = createCanvasSpring({ isFullscreen: true, clock: fsClock, enabled: () => true });
	const firstOpen = fsSpring.openRows(entry, 20, 1);
	strictEqual(firstOpen, 1);
	strictEqual(fsSpring.isAnimating(), true);
	fsSpring.captureFrame(entry, snapshot);
	const seenHeights = [firstOpen];
	for (let step = 0; step < 30 && fsSpring.isAnimating(); step += 1) {
		const next = timers.filter((t) => !t.cleared).sort((a, b) => a.at - b.at)[0];
		if (!next) break;
		next.cleared = true;
		nowMs = next.at;
		next.cb();
		seenHeights.push(fsSpring.openRows(entry, 20, 1));
	}
	strictEqual(seenHeights.at(-1), 20);
	ok(
		seenHeights.some((h) => h > 1 && h < 20),
		`expanded progressively: ${seenHeights.join(",")}`,
	);
	strictEqual(fsClock.activeCount(), 0, "idle once settled");

	// Closing springs down from 20 and cancels immediately on keypress.
	const closing = fsSpring.closingLines(80, 1);
	ok(closing !== null && closing.length > 3);
	strictEqual(fsSpring.isAnimating(), true);
	fsSpring.cancelCollapse();
	strictEqual(fsSpring.isAnimating(), false);
	strictEqual(fsSpring.closingLines(80, 1), null);
	strictEqual(fsClock.activeCount(), 0);

	// Reset clears active canvas state so switching directly to a non-canvas dock never triggers a ghost collapse.
	fsSpring.openRows(entry, 20, 1);
	fsSpring.captureFrame(entry, snapshot);
	fsSpring.reset();
	strictEqual(fsSpring.isAnimating(), false);
	strictEqual(fsSpring.closingLines(80, 1), null);
	strictEqual(fsClock.activeCount(), 0);

	// SSH stops all motion (including fullscreen canvas spring, receipt settle, and painters).
	withEnv({ SSH_CONNECTION: "1.2.3.4 22 5.6.7.8 50000", PANCODE_REDUCE_MOTION: undefined, NO_COLOR: undefined }, () => {
		const sshClock = makeClock();
		const sshSpring = createCanvasSpring({ isFullscreen: true, clock: sshClock });
		strictEqual(sshSpring.openRows(entry, 20, 1), 20);
		strictEqual(sshSpring.isAnimating(), false);
		strictEqual(sshClock.activeCount(), 0);
		const dark = createPancodeTheme({ background: "dark", truecolor: true, color: true });
		strictEqual(paintBrandShimmer(dark, "thinking", 0.5, "fieldValue"), dark.fg("fieldValue", "thinking"));
		strictEqual(paintRoleTransition(dark, "✗", "wordmark", "error", 0.05), dark.style("error", "✗", {}));
		strictEqual(paintWelcomeSweep(dark, WELCOME_WORDMARK, 0.45, false), null);
		strictEqual(isReceiptSettling({ outcome: "Done", endedAtMs: 10_000 }, 10_050), false);
	});
});
