// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Re-export the PanCode terminal-engine primitives the interactive layer consumes. Adding a
 * new terminal-engine symbol to PanCode happens here first, then the consuming file in
 * src/interactive/ imports it from this module.
 */

export type {
	AutocompleteItem,
	AutocompleteProvider,
	AutocompleteSuggestions,
	Color,
	Component,
	EditorTheme,
	Keybinding,
	KeybindingConflict,
	KeybindingDefinitions,
	KeybindingsConfig,
	KeyId,
	MarkdownTheme,
	OverlayHandle,
	OverlayOptions,
	OverlayUnfocusOptions,
	ScrollViewScrollbar,
	SelectItem,
	SelectListTheme,
	SettingItem,
	Terminal,
	Tokens,
	TUI,
	TuiAltScreenOptions,
	TuiMode,
	TuiMouseEvent,
	TuiMouseEventResult,
} from "@earendil-works/pi-tui";

/**
 * Structural projection of the terminal engine covering just the progress
 * sink. The engine-boundary rules keep terminal-engine value imports inside this
 * module; consumers accept this narrower shape so the helper is unit-testable
 * without a real ProcessTerminal.
 */
interface AgentProgressSink {
	setProgress(active: boolean): void;
}

/**
 * Toggle OSC 9;4 indeterminate progress around an agent run. The PanCode terminal
 * engine emits the sequence terminals like WezTerm, Ghostty,
 * Konsole, and Windows Terminal render as a taskbar/tab progress badge.
 *
 * Start/stop are idempotent: repeated calls coalesce so multiple agent_start
 * events in a row (or a stop with no active run) never emit stray sequences.
 */
export function createAgentProgress(terminal: AgentProgressSink): {
	start(): void;
	stop(): void;
	isActive(): boolean;
} {
	let active = false;
	return {
		start(): void {
			if (active) return;
			active = true;
			terminal.setProgress(true);
		},
		stop(): void {
			if (!active) return;
			active = false;
			terminal.setProgress(false);
		},
		isActive(): boolean {
			return active;
		},
	};
}
// Values come from pi-tui's modules, never its root barrel: the barrel re-exports the Markdown renderer, whose
// marked parser and LaTeX tables would otherwise be evaluated before the instant shell's first frame. The renderer
// lives in ./tui-markdown.ts for the surfaces that draw Markdown.
export { CombinedAutocompleteProvider } from "@earendil-works/pi-tui/dist/autocomplete.js";
export {
	colorToOklch,
	colorToRgb,
	mixColors,
	oklchColor,
	rgbColor,
	styleText,
} from "@earendil-works/pi-tui/dist/colors.js";
export { Box } from "@earendil-works/pi-tui/dist/components/box.js";
export { Editor } from "@earendil-works/pi-tui/dist/components/editor.js";
export { HStack } from "@earendil-works/pi-tui/dist/components/h-stack.js";
export { Image } from "@earendil-works/pi-tui/dist/components/image.js";
export { Input } from "@earendil-works/pi-tui/dist/components/input.js";
export { MouseRegion } from "@earendil-works/pi-tui/dist/components/mouse-region.js";
export { ScrollView } from "@earendil-works/pi-tui/dist/components/scroll-view.js";
export { SelectList } from "@earendil-works/pi-tui/dist/components/select-list.js";
export { Text } from "@earendil-works/pi-tui/dist/components/text.js";
export { VStack } from "@earendil-works/pi-tui/dist/components/v-stack.js";
export { fuzzyFilter, fuzzyMatch } from "@earendil-works/pi-tui/dist/fuzzy.js";
export {
	getKeybindings,
	getSelectPageIndex,
	KeybindingsManager,
	setKeybindings,
	TUI_KEYBINDINGS,
} from "@earendil-works/pi-tui/dist/keybindings.js";
export { decodePrintableKey, isKeyRelease, isKeyRepeat, matchesKey } from "@earendil-works/pi-tui/dist/keys.js";
export { ProcessTerminal } from "@earendil-works/pi-tui/dist/terminal.js";
export { getCapabilities, setCapabilities } from "@earendil-works/pi-tui/dist/terminal-image.js";
export { Container, renderFakeCursor } from "@earendil-works/pi-tui/dist/tui.js";
export { TuiAltScreen } from "@earendil-works/pi-tui/dist/tui-alt-screen.js";
export { TuiMainScreen } from "@earendil-works/pi-tui/dist/tui-main-screen.js";
export {
	extractAnsiCode,
	stripTerminalSequences,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui/dist/utils.js";
export type { ApplicationInputTui } from "./application-input-tui.js";
export { ApplicationInputTuiAltScreen, ApplicationInputTuiMainScreen } from "./application-input-tui.js";
export {
	InstrumentedTuiAltScreen,
	InstrumentedTuiMainScreen,
	type TuiRenderObserver,
	type TuiRenderPhase,
} from "./instrumented-tui.js";
export { COPY_JOIN_MARK, COPY_TIGHT_MARK, copyMark, leadingCopyMark } from "./selection-text.js";
