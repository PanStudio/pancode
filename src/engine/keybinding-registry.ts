// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * pi-tui's keybinding registry without the root barrel. Every boot validates the operator's keybindings, headless
 * runs included, and that needs only pi-tui's keybindings and keys modules; going through ./tui.js would evaluate
 * the whole bundled terminal engine first. The barrel re-exports these same modules, so the process-wide registry
 * `setKeybindings` installs is the one the TUI components read.
 */

export {
	getKeybindings,
	KeybindingsManager,
	setKeybindings,
	TUI_KEYBINDINGS,
} from "@earendil-works/pi-tui/dist/keybindings.js";
export { matchesKey } from "@earendil-works/pi-tui/dist/keys.js";
