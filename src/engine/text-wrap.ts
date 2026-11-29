// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * ANSI-aware, display-width text wrapping, truncation and measurement for surfaces that run before or without the
 * terminal UI: the shutdown notice in src/core/termination.ts, headless telemetry projections and the interactive
 * theme labels the boot keybinding notices format.
 *
 * This deep-imports pi-tui's utils module instead of going through ./tui-primitives.js or ./tui.js. Those re-export
 * the pi-tui root barrel, which has no sideEffects flag and is bundled, so importing either from a non-TUI path
 * evaluates the whole terminal engine (editor, markdown, latex, images) on every headless run or `pancode connections`.
 * The utils module alone is a leaf.
 */

export {
	stripTerminalSequences,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui/dist/utils.js";
